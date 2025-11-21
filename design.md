# URL Shortener Service Design

## Database Schema

### `urls` Table
| Column | Type | Description | Constraints |
|--------|------|-------------|-------------|
| slug | string | Short identifier for the URL (e.g., "abc123") | PRIMARY KEY, UNIQUE |
| target_url | string | The full URL to redirect to | NOT NULL |
| count | integer | Click/usage counter | DEFAULT 0 |

## Design Decisions

1. **Primary Key**: `slug` is the primary key and must be unique
2. **Count Type**: `count` is an integer with a default value of 0
3. **Slug Generation**: Use `nanoid` library for auto-generating slugs
   - Length: 7 characters
   - Character set: URL-safe (A-Za-z0-9_-)
   - Max retry attempts for collisions: 5
4. **Architecture Pattern**: CloudFront caching with log-based counting (see Architecture Options below)

## Architecture Options

### Option A: Real-Time Counting (No Cache)

**Flow:**
```
User → CloudFront → Origin Server → Database (increment count)
                                  → Redirect to target_url
```

**Characteristics:**
- No caching on CloudFront
- Every request hits the origin server
- Database count updated on every click
- Use `Cache-Control: no-cache, no-store, must-revalidate`

**Pros:**
- Real-time, accurate counts
- Simple implementation
- Immediate consistency

**Cons:**
- Slower redirects (full round trip to origin)
- Higher database load (write on every request)
- More expensive (more origin requests)
- Doesn't scale well for viral links
- Limited to database throughput

**Best for:**
- Low to medium traffic
- Need real-time counts
- Simple use cases

---

### Option B: CloudFront Caching with Log-Based Counting (RECOMMENDED)

**Flow:**
```
User → CloudFront Edge (cached redirect) → Fast redirect
                     ↓
              Access Log to S3

Batch Process (hourly/daily):
S3 Access Logs → Amazon Athena → Aggregate counts → Update database
```

**Characteristics:**
- CloudFront caches redirect responses at edge locations
- All requests logged to S3 (including cache hits)
- Counts updated via batch processing from logs
- Use `Cache-Control: public, max-age=31536000` (1 year)

**Pros:**
- **Much faster redirects**: Served from edge locations (milliseconds)
- **Highly scalable**: Handles millions of requests easily
- **Lower costs**: Fewer origin requests, less database load
- **Rich analytics**: Logs include geo-location, user agent, referrer, etc.
- **No database writes on hot path**: Better performance
- **Handles traffic spikes**: CloudFront absorbs load

**Cons:**
- Delayed counts (minutes to hours, depending on batch frequency)
- More complex setup (log processing pipeline)
- Eventual consistency
- Requires additional AWS services (S3, Athena, Lambda)

**Best for:**
- High traffic applications
- Scalability requirements
- Analytics use cases
- Cost optimization

---

### CloudFront Access Logs

**Key Information:**
- CloudFront logs **ALL requests**, including cache hits
- Logs stored in Amazon S3
- Log field `x-edge-response-result-type` indicates:
  - `Hit` = Served from CloudFront cache
  - `Miss` = Fetched from origin
  - `RefreshHit` = Cached but expired, revalidated

**Log Fields Available:**
- Request timestamp
- Request path (slug)
- Client IP address
- Geographic location
- User agent
- Referrer
- Response status
- Bytes transferred

---

### Log Processing Implementation

#### 1. Enable CloudFront Access Logging
```
CloudFront Distribution Settings:
- Enable Standard Logging
- S3 Bucket: your-cloudfront-logs
- Log Prefix: cloudfront/url-shortener/
```

#### 2. Query Logs with Amazon Athena
```sql
-- Create table for CloudFront logs
CREATE EXTERNAL TABLE cloudfront_logs (
  date DATE,
  time STRING,
  location STRING,
  bytes BIGINT,
  request_ip STRING,
  method STRING,
  host STRING,
  uri STRING,
  status INT,
  referrer STRING,
  user_agent STRING,
  query_string STRING,
  cookie STRING,
  result_type STRING,
  request_id STRING,
  host_header STRING,
  request_protocol STRING,
  request_bytes BIGINT,
  time_taken FLOAT,
  xforwarded_for STRING,
  ssl_protocol STRING,
  ssl_cipher STRING,
  response_result_type STRING,
  http_version STRING
)
ROW FORMAT DELIMITED
FIELDS TERMINATED BY '\t'
LOCATION 's3://your-cloudfront-logs/cloudfront/url-shortener/'
TBLPROPERTIES ('skip.header.line.count'='2');

-- Count requests per slug
SELECT
  uri as slug,
  COUNT(*) as click_count,
  COUNT(DISTINCT request_ip) as unique_ips
FROM cloudfront_logs
WHERE date >= DATE('2025-01-01')
  AND uri LIKE '/%'
GROUP BY uri
ORDER BY click_count DESC;
```

#### 3. Batch Update Counts (Lambda Function)
```javascript
import { Athena, S3 } from 'aws-sdk';
import { Pool } from 'pg'; // or your database client

const athena = new Athena();
const db = new Pool({ /* database config */ });

export async function updateCountsFromLogs(event) {
  try {
    // 1. Get last processed timestamp from database or state
    const lastProcessed = await getLastProcessedTime();

    // 2. Query Athena for new requests since last run
    const queryResults = await executeAthenaQuery(`
      SELECT
        uri as slug,
        COUNT(*) as new_clicks
      FROM cloudfront_logs
      WHERE date >= DATE('${lastProcessed}')
        AND uri LIKE '/%'
      GROUP BY uri
    `);

    // 3. Update counts in database (atomic increment)
    for (const row of queryResults) {
      const slug = row.slug.substring(1); // Remove leading '/'

      await db.query(
        'UPDATE urls SET count = count + $1 WHERE slug = $2',
        [row.new_clicks, slug]
      );
    }

    // 4. Update last processed timestamp
    await saveLastProcessedTime(new Date());

    console.log(`Updated counts for ${queryResults.length} slugs`);

  } catch (error) {
    console.error('Error updating counts:', error);
    throw error;
  }
}

async function executeAthenaQuery(sql) {
  // Start query execution
  const { QueryExecutionId } = await athena.startQueryExecution({
    QueryString: sql,
    ResultConfiguration: {
      OutputLocation: 's3://your-athena-results/'
    }
  }).promise();

  // Wait for query to complete
  let status = 'RUNNING';
  while (status === 'RUNNING' || status === 'QUEUED') {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const { QueryExecution } = await athena.getQueryExecution({
      QueryExecutionId
    }).promise();
    status = QueryExecution.Status.State;
  }

  if (status !== 'SUCCEEDED') {
    throw new Error(`Query failed with status: ${status}`);
  }

  // Get results
  const results = await athena.getQueryResults({
    QueryExecutionId
  }).promise();

  // Parse results
  const rows = results.ResultSet.Rows.slice(1); // Skip header
  return rows.map(row => ({
    slug: row.Data[0].VarCharValue,
    new_clicks: parseInt(row.Data[1].VarCharValue)
  }));
}
```

#### 4. Schedule Batch Processing
```
AWS EventBridge Rule:
- Schedule: rate(1 hour)  // or cron expression
- Target: Lambda function (updateCountsFromLogs)
```

---

### Option C: API Gateway Caching

**Flow:**
```
User → API Gateway (regional cache) → Lambda/Server → Database
                                    → Redirect to target_url
```

**Characteristics:**
- API Gateway caches responses at the regional level (where API is deployed)
- Cache stored in API Gateway's own cache cluster
- Use `Cache-Control` headers to control caching behavior
- Caching enabled per-stage or per-method

**Configuration:**
- TTL: 0-3600 seconds (max 1 hour)
- Cache sizes: 0.5 GB to 237 GB
- Hourly pricing based on cache size
- Only available for REST APIs (not HTTP APIs)

**Pros:**
- Built into API Gateway (no additional service needed)
- Works with API Gateway authentication/authorization
- Easy to enable and configure
- Can enable/disable per method or endpoint

**Cons:**
- **Regional caching only** (not at edge locations)
- **Higher latency** than CloudFront (single region vs 400+ edge locations)
- **Expensive**: Charged hourly even with low traffic
- **Short max TTL**: Only 1 hour (vs CloudFront's 1 year)
- **Caches errors**: Will cache 404s and 500s
- **Max response size**: 1 MB
- **Limited access logs**: Not as rich as CloudFront logs

**Best for:**
- API responses with short TTL needs
- JSON data that changes frequently
- Regional audience (users in one geographic area)
- Need API Gateway features (throttling, auth, API keys)

---

### Caching Comparison: CloudFront vs API Gateway

| Feature | API Gateway Caching | CloudFront Caching |
|---------|-------------------|-------------------|
| **Cache Location** | Regional (single AWS region) | Global (400+ edge locations) |
| **Latency** | Medium (regional round-trip) | Very low (nearest edge location) |
| **Max TTL** | 1 hour (3600 seconds) | 1 year (31,536,000 seconds) |
| **Min TTL** | 0 seconds | 0 seconds |
| **Pricing Model** | Hourly (always charged) | Per-request + data transfer |
| **Access Logs** | API Gateway logs (basic) | CloudFront logs (rich analytics) |
| **Log Analytics** | CloudWatch Logs Insights | Amazon Athena (SQL) |
| **Caches Redirects** | Yes | Yes |
| **Error Caching** | Yes (automatic) | Yes (configurable) |
| **Max Cached Size** | 1 MB | 20 GB (default), 30 GB (max) |
| **API Types** | REST APIs only | Any HTTP/HTTPS traffic |
| **Best For** | API responses, short TTL | CDN, static content, redirects |

---

### Recommendation

**Use Option B (CloudFront Caching with Log-Based Counting)** because:

1. URL shorteners need to be **extremely fast** - every millisecond counts
   - CloudFront edge locations provide lower latency than regional API Gateway cache
2. Counts don't need to be real-time - hourly/daily updates are sufficient
3. Viral links can generate millions of clicks - need scalability
   - CloudFront handles global scale better than API Gateway cache
4. Access logs provide rich analytics data for free
   - CloudFront logs include geo-location, user agent, referrer
5. Much more cost-effective at scale
   - CloudFront: Pay per request (scales with usage)
   - API Gateway: Pay hourly (fixed cost even with low traffic)
6. Longer cache duration
   - CloudFront: Cache for 1 year (URL mappings rarely change)
   - API Gateway: Max 1 hour (more origin hits, higher costs)

**Why Not API Gateway Caching?**
- Single region cache vs global edge network
- Higher latency for international users
- Expensive for always-on caching
- Limited to 1 hour TTL (frequent cache expiration)
- Less detailed access logs

**When API Gateway Caching Makes Sense:**
- Building a traditional REST API (JSON responses)
- Data changes frequently (minutes, not days)
- Users primarily in one geographic region
- Need API Gateway features (throttling, API keys, request validation)
- Short cache durations are acceptable

**Hybrid Option:**
You can use both CloudFront AND API Gateway together:
```
User → CloudFront (edge cache) → API Gateway (no cache) → Lambda/Server
```
- CloudFront provides edge caching and logs
- API Gateway provides routing, throttling, auth
- No need for API Gateway caching (CloudFront handles it)
- Best of both worlds

If you need real-time counts for specific use cases, you can implement cache bypass:
- Most requests: cached (fast, scalable)
- Special requests: bypass cache with query parameter (e.g., `?realtime=1`)

## Concurrency & Safety

### Incrementing Count Safely

When multiple requests hit the same short URL simultaneously, we need to avoid race conditions. Here are the options:

#### Option 1: Atomic Database Operations (RECOMMENDED)
Use the database's atomic increment feature:
```sql
UPDATE urls SET count = count + 1 WHERE slug = ?
```
This is handled atomically by the database, preventing race conditions.

**Pros:**
- Simple and fast
- No application-level locking needed
- Database handles concurrency internally
- Works across multiple processes/servers

**Cons:**
- None for this use case

#### Option 2: Row-Level Locking
Use SELECT FOR UPDATE to lock the row:
```sql
BEGIN TRANSACTION;
SELECT count FROM urls WHERE slug = ? FOR UPDATE;
UPDATE urls SET count = ? WHERE slug = ?;
COMMIT;
```

**Pros:**
- Explicit control over locking
- Can read current value safely

**Cons:**
- More complex
- Slower due to locking overhead
- Can cause contention on popular URLs

#### Option 3: Optimistic Locking
Add a `version` column and retry on conflicts:
```sql
UPDATE urls SET count = count + 1, version = version + 1
WHERE slug = ? AND version = ?
```

**Pros:**
- No locks held
- Better for high concurrency

**Cons:**
- Requires retry logic
- Adds complexity
- Needs additional version column

### Recommendation
Use **Option 1 (Atomic Database Operations)** - it's simple, safe, and performs well.

---

### Application-Level Mutexes: Not Needed

**Question:** Should we use application-level mutexes (like `async-mutex`) for concurrency control?

**Answer:** **No.** For this URL shortener, application-level mutexes are not needed and would be counterproductive.

#### Why JavaScript/TypeScript Can Have Race Conditions

Even though JavaScript is single-threaded, asynchronous operations can still cause race conditions:

```typescript
// RACE CONDITION EXAMPLE
let count = 0;

async function increment() {
  const current = count;  // Read
  await delay(10);        // Async operation (event loop continues)
  count = current + 1;    // Write (might overwrite another increment)
}

// These operations interleave!
await Promise.all([increment(), increment(), increment()]);
console.log(count); // Could be 1, 2, or 3 - NOT deterministic!
```

#### Available Mutex Libraries

If you did need application-level mutexes, these are available:

**async-mutex** (Most popular):
```bash
npm install async-mutex
```

```typescript
import { Mutex } from 'async-mutex';

const mutex = new Mutex();

await mutex.runExclusive(async () => {
  // Only one execution at a time
  await criticalOperation();
});
```

**Other options:**
- `async-lock`: Named locks with simple API
- `mutex-ts`: Modern TypeScript with `using` syntax support
- `redlock`: Distributed locks across multiple servers (Redis-based)

#### Why NOT to Use Mutexes for Count Incrementing

**❌ Bad Approach:**
```typescript
import { Mutex } from 'async-mutex';

const mutex = new Mutex();

async function redirectShortUrl(slug: string) {
  const release = await mutex.acquire();
  try {
    const url = await db.query('SELECT * FROM urls WHERE slug = ?', [slug]);
    await db.query(
      'UPDATE urls SET count = ? WHERE slug = ?',
      [url.count + 1, slug]
    );
    return url.target_url;
  } finally {
    release();
  }
}
```

**Problems:**
- Only works within a **single Node.js process**
- Doesn't work across multiple servers (horizontal scaling impossible)
- Creates a bottleneck (serializes all redirect requests)
- Mutex lost on server restart
- Adds complexity for no benefit

**✅ Good Approach (Database Atomic Operations):**
```typescript
async function redirectShortUrl(slug: string) {
  // 1. Read (no lock needed)
  const result = await db.query(
    'SELECT target_url FROM urls WHERE slug = ?',
    [slug]
  );

  if (!result) throw new Error('Not found');

  // 2. Atomic increment (database handles locking)
  await db.query(
    'UPDATE urls SET count = count + 1 WHERE slug = ?',
    [slug]
  );

  return result.target_url;
}
```

**Why this is better:**
- Database engine handles all locking internally
- Works across multiple servers/processes
- Highly optimized (databases are designed for this)
- No application-level bottleneck
- Survives server restarts

#### Slug Generation: Database Handles It

You might think mutexes are needed for slug generation collision handling, but the database UNIQUE constraint handles this:

```typescript
async function createShortUrl(target_url: string) {
  const MAX_RETRIES = 5;

  for (let attempts = 0; attempts < MAX_RETRIES; attempts++) {
    const slug = nanoid(7);

    try {
      // Database UNIQUE constraint prevents duplicates
      await db.query(
        'INSERT INTO urls (slug, target_url, count) VALUES (?, ?, 0)',
        [slug, target_url]
      );

      return { slug, target_url };
    } catch (error) {
      // Duplicate key error - try again with new slug
      if (error.code === 'ER_DUP_ENTRY' || error.code === '23505') {
        continue;
      }
      throw error;
    }
  }

  throw new Error('Failed to generate unique slug');
}
```

**Benefits:**
- No mutex needed
- Database guarantees uniqueness
- Works across all servers
- Simple retry logic

#### When You WOULD Need Mutexes

Application-level mutexes are useful for:

1. **In-memory state within a single process**
   ```typescript
   const cache = new Map();
   const cacheMutex = new Mutex();

   await cacheMutex.runExclusive(async () => {
     if (!cache.has(key)) {
       cache.set(key, await expensiveOperation());
     }
   });
   ```

2. **Rate limiting within a process**
   ```typescript
   const limiter = new Semaphore(10); // Max 10 concurrent operations

   await limiter.runExclusive(async () => {
     await callExternalAPI();
   });
   ```

3. **File operations within a process**
   ```typescript
   const fileMutex = new Mutex();

   await fileMutex.runExclusive(async () => {
     await fs.writeFile('data.json', JSON.stringify(data));
   });
   ```

#### For Multi-Server Distributed Locking

If you need locks across multiple servers, use **Redlock** (Redis-based):

```bash
npm install redlock ioredis
```

```typescript
import Redlock from 'redlock';
import Redis from 'ioredis';

const redis = new Redis();
const redlock = new Redlock([redis]);

async function criticalSection() {
  const lock = await redlock.acquire(['resource-key'], 1000); // 1 sec TTL

  try {
    // Critical section across all servers
    await operation();
  } finally {
    await lock.release();
  }
}
```

**But for this URL shortener, even distributed locks are unnecessary** - the database handles everything.

#### Summary: Trust Your Database

- **Count incrementing**: Database atomic operations (no mutex)
- **Slug uniqueness**: Database UNIQUE constraint (no mutex)
- **Concurrency**: Database handles locking internally (no mutex)

Application-level mutexes would add complexity without providing any benefit for this use case.

---

## Questions to Consider

1. **Timestamps**: Do we need `created_at` and `updated_at` fields?
4. **Expiration**: Should shortened URLs expire after a certain time?
5. **User Association**: Do we need to track which user created each short URL?
6. **Custom Slugs**: Should users be able to specify custom slugs, or only auto-generated ones?
7. **Analytics**: Beyond count, do we need to track other metrics (e.g., referrers, locations, timestamps)?

## Core Functions

### `createShortUrl(target_url: string, slug?: string)`

Creates a new short URL entry in the database.

**Parameters:**
- `target_url` (required): The full URL to redirect to
- `slug` (optional): Custom slug to use. If not provided, generate one automatically

**Logic:**
1. Validate `target_url` is a valid URL format
2. If `slug` is provided:
   - Validate slug format (alphanumeric, length constraints, etc.)
   - Check if slug already exists in database
   - If exists, return error (slug taken)
   - If available, use the custom slug
3. If `slug` is NOT provided:
   - Generate a random slug using `nanoid(7)`
   - Check for collisions in database
   - If collision occurs, retry with new slug (max 5 retries)
   - If max retries exceeded, return error
4. Insert new record: `INSERT INTO urls (slug, target_url, count) VALUES (?, ?, 0)`
5. Return the created short URL

**Implementation Example:**
```javascript
import { nanoid } from 'nanoid';

async function createShortUrl(target_url, slug) {
  // 1. Validate target_url
  if (!isValidUrl(target_url)) {
    throw new Error('Invalid URL format');
  }

  // 2. Handle custom slug
  if (slug) {
    if (!isValidSlug(slug)) {
      throw new Error('Invalid slug format');
    }
    const exists = await checkSlugExists(slug);
    if (exists) {
      throw new Error('Slug already taken');
    }
  } else {
    // 3. Auto-generate slug with collision handling
    let attempts = 0;
    const MAX_RETRIES = 5;

    while (attempts < MAX_RETRIES) {
      slug = nanoid(7);
      const exists = await checkSlugExists(slug);
      if (!exists) break;
      attempts++;
    }

    if (attempts === MAX_RETRIES) {
      throw new Error('Failed to generate unique slug');
    }
  }

  // 4. Insert into database
  await db.query(
    'INSERT INTO urls (slug, target_url, count) VALUES (?, ?, 0)',
    [slug, target_url]
  );

  // 5. Return result
  return {
    slug,
    target_url,
    short_url: `https://short.url/${slug}`
  };
}
```

**Return Value:**
```
{
  slug: string,
  target_url: string,
  short_url: string  // e.g., "https://short.url/abc123"
}
```

**Error Cases:**
- Invalid target_url format
- Custom slug already taken
- Custom slug invalid format
- Database errors
- Max retries exceeded for auto-generated slug

**Dependencies:**
```bash
npm install nanoid
```

---

### `redirectShortUrl(slug: string)`

Looks up a short URL by slug and redirects to the target URL.

**Parameters:**
- `slug` (required): The short URL slug to look up

**Logic (with CloudFront Caching):**
1. Query database for the slug: `SELECT target_url FROM urls WHERE slug = ?`
2. If not found, return 404 error
3. If found:
   - Set cache headers for CloudFront: `Cache-Control: public, max-age=31536000`
   - Redirect to target_url with HTTP 302 (temporary redirect)
   - Count will be updated later via log processing (see Architecture Options)

**Logic (without CloudFront Caching):**
1. Query database for the slug: `SELECT target_url FROM urls WHERE slug = ?`
2. If not found, return 404 error
3. If found:
   - Atomically increment count: `UPDATE urls SET count = count + 1 WHERE slug = ?`
   - Set no-cache headers: `Cache-Control: no-cache, no-store, must-revalidate`
   - Redirect to target_url with HTTP 302 (temporary redirect)

**Implementation Example:**
```javascript
async function redirectShortUrl(slug) {
  // 1. Look up the slug
  const result = await db.query(
    'SELECT target_url FROM urls WHERE slug = ?',
    [slug]
  );

  // 2. Check if exists
  if (!result || result.length === 0) {
    throw new Error('Short URL not found');
  }

  const { target_url } = result[0];

  // 3. Atomically increment count
  await db.query(
    'UPDATE urls SET count = count + 1 WHERE slug = ?',
    [slug]
  );

  // 4. Return target URL for redirect
  return target_url;
}
```

**HTTP Response:**
- Status: 301 (Moved Permanently) or 302 (Found)
- Header: `Location: {target_url}`

**Error Cases:**
- Slug not found (404)
- Database errors (500)

**Design Considerations:**
- **Redirect Type**:
  - 301 (Permanent): Better for SEO, but browsers/proxies may cache
  - 302 (Temporary): Ensures every click is counted, but slightly worse for SEO
  - Recommendation: Use 302 to ensure accurate count tracking
- **Performance**: This will be the most frequently called endpoint, optimize with:
  - Database indexes on slug (already covered by PRIMARY KEY)
  - Consider caching popular URLs (Redis/Memcached)

---

## API Endpoints

### POST /shorten
Creates a new short URL.

**Request Body:**
```json
{
  "target_url": "https://example.com/very/long/url",
  "slug": "custom"
}
```
Note: `slug` is optional

**Response (201 Created):**
```json
{
  "slug": "V1StGXR",
  "target_url": "https://example.com/very/long/url",
  "short_url": "https://short.url/V1StGXR"
}
```

**Error Responses:**
- 400: Invalid URL format or slug format
- 409: Slug already taken
- 500: Server error

**Implementation:** Calls `createShortUrl(target_url, slug?)`

---

### GET /:slug
Redirects to the target URL. Count tracking depends on architecture choice (see Architecture Options).

**Example:** `GET /V1StGXR`

**Response:**
- 302 Found
- Header: `Location: https://example.com/very/long/url`
- Header: `Cache-Control: public, max-age=31536000` (if using CloudFront caching)
- Header: `Cache-Control: no-cache, no-store, must-revalidate` (if using real-time counting)

**Error Responses:**
- 404: Short URL not found
- 500: Server error

**Implementation:** Calls `redirectShortUrl(slug)`

---

### GET /stats/:slug (Future)
Get analytics for a short URL (to be designed later).

---

## Database Implementation Options

Choosing the right database is critical for performance, scalability, and cost. Here are three main options:

### Option 1: Traditional Relational Database (PostgreSQL, MySQL)

**Schema:**
```sql
CREATE TABLE urls (
  slug VARCHAR(7) PRIMARY KEY,
  target_url VARCHAR(2048) NOT NULL,
  count INTEGER DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_target_url ON urls(target_url);
```

**Implementation:**
```typescript
// PostgreSQL example
import { Pool } from 'pg';

const pool = new Pool({
  host: 'localhost',
  database: 'urlshortener',
  user: 'postgres',
  password: 'password'
});

async function getUrlBySlug(slug: string) {
  const result = await pool.query(
    'SELECT target_url FROM urls WHERE slug = $1',
    [slug]
  );
  return result.rows[0];
}

async function incrementCount(slug: string) {
  await pool.query(
    'UPDATE urls SET count = count + 1 WHERE slug = $1',
    [slug]
  );
}

async function createShortUrl(slug: string, target_url: string) {
  await pool.query(
    'INSERT INTO urls (slug, target_url, count) VALUES ($1, $2, 0)',
    [slug, target_url]
  );
}
```

**Pros:**
- **ACID compliance**: Strong consistency guarantees
- **Atomic operations**: Built-in support for `count = count + 1`
- **Rich querying**: Complex queries, joins, aggregations
- **Mature ecosystem**: Well-understood, many tools
- **Cost-effective**: Open-source options available
- **Backup/restore**: Excellent tooling

**Cons:**
- **Vertical scaling limits**: Single-server bottleneck
- **Lower throughput**: Compared to in-memory solutions
- **Higher latency**: ~1-5ms per query
- **Connection pooling**: Need to manage connections

**Performance:**
- Read: 10,000-50,000 queries/second (single server)
- Write: 5,000-20,000 queries/second (single server)
- Latency: 1-5ms

**Best for:**
- Medium traffic (thousands to hundreds of thousands of requests/day)
- Need complex analytics queries
- Budget-conscious projects
- Need strong consistency

**Cost Example (AWS RDS):**
- Small instance (db.t3.small): ~$30/month
- Medium instance (db.t3.medium): ~$60/month
- Large instance (db.m5.large): ~$150/month

---

### Option 2: Redis (In-Memory Key-Value Store)

**Schema:**
```
Key Pattern: url:{slug}
Value: JSON string with target_url and count
Example: "url:abc123" -> '{"target_url":"https://example.com","count":42}'

Or use Redis Hash:
HSET url:abc123 target_url "https://example.com" count 42
```

**Implementation:**
```typescript
import Redis from 'ioredis';

const redis = new Redis({
  host: 'localhost',
  port: 6379
});

async function getUrlBySlug(slug: string) {
  const data = await redis.hgetall(`url:${slug}`);
  if (!data.target_url) return null;

  return {
    target_url: data.target_url,
    count: parseInt(data.count || '0')
  };
}

async function incrementCount(slug: string) {
  // Atomic increment
  await redis.hincrby(`url:${slug}`, 'count', 1);
}

async function createShortUrl(slug: string, target_url: string) {
  // Check if exists first
  const exists = await redis.exists(`url:${slug}`);
  if (exists) {
    throw new Error('Slug already taken');
  }

  await redis.hset(`url:${slug}`, {
    target_url,
    count: 0
  });
}

// For slug uniqueness check during generation
async function slugExists(slug: string): Promise<boolean> {
  return (await redis.exists(`url:${slug}`)) === 1;
}
```

**Pros:**
- **Extremely fast**: Sub-millisecond latency
- **High throughput**: 100,000+ operations/second
- **Atomic operations**: Built-in INCR, HINCRBY commands
- **Simple data model**: Perfect for key-value lookups
- **Pub/Sub support**: Real-time features
- **Persistence options**: RDB snapshots or AOF logging

**Cons:**
- **Memory cost**: All data must fit in RAM
- **No complex queries**: Limited to key lookups
- **Durability concerns**: Data loss risk if not configured properly
- **Scaling complexity**: Need Redis Cluster for >256 GB
- **No JOIN support**: Can't do relational queries

**Performance:**
- Read: 100,000-200,000+ ops/second (single instance)
- Write: 80,000-150,000+ ops/second (single instance)
- Latency: <1ms (sub-millisecond)

**Best for:**
- Very high traffic (millions of requests/day)
- Need lowest possible latency
- Simple key-value access patterns
- Can afford higher memory costs
- Have backup/persistence strategy

**Cost Example (AWS ElastiCache):**
- Small (cache.t3.small, 1.37 GB): ~$35/month
- Medium (cache.m5.large, 6.38 GB): ~$150/month
- Large (cache.m5.xlarge, 12.93 GB): ~$300/month
- Very Large (cache.r5.xlarge, 25.05 GB): ~$240/month

**Data Size Estimation:**
```
Average record size:
- Key: 15 bytes ("url:" + 7 char slug)
- Target URL: 100 bytes (average)
- Count: 8 bytes (integer)
- Overhead: ~50 bytes (Redis internal)
Total: ~173 bytes per URL

1 million URLs = 173 MB
10 million URLs = 1.73 GB
50 million URLs = 8.65 GB
```

**Persistence Configuration:**
```redis
# In redis.conf
# Snapshot: Save after 60 seconds if 1000+ keys changed
save 60 1000

# Or use AOF for better durability
appendonly yes
appendfsync everysec
```

---

### Option 3: DynamoDB (AWS NoSQL)

**Schema:**
```
Table: urls
Partition Key: slug (String)
Attributes:
- target_url (String)
- count (Number)
- created_at (Number - Unix timestamp)

GSI (Optional): target_url-index for reverse lookups
```

**Implementation:**
```typescript
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({ region: 'us-east-1' });
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = 'urls';

async function getUrlBySlug(slug: string) {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { slug }
  }));

  return result.Item;
}

async function incrementCount(slug: string) {
  // Atomic increment with UpdateExpression
  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: { slug },
    UpdateExpression: 'SET #count = #count + :inc',
    ExpressionAttributeNames: {
      '#count': 'count'
    },
    ExpressionAttributeValues: {
      ':inc': 1
    }
  }));
}

async function createShortUrl(slug: string, target_url: string) {
  // ConditionExpression ensures slug doesn't already exist
  try {
    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        slug,
        target_url,
        count: 0,
        created_at: Math.floor(Date.now() / 1000)
      },
      ConditionExpression: 'attribute_not_exists(slug)'
    }));
  } catch (error) {
    if (error.name === 'ConditionalCheckFailedException') {
      throw new Error('Slug already taken');
    }
    throw error;
  }
}
```

**DynamoDB Table Configuration:**
```typescript
// CloudFormation/CDK
{
  TableName: 'urls',
  KeySchema: [
    { AttributeName: 'slug', KeyType: 'HASH' } // Partition key
  ],
  AttributeDefinitions: [
    { AttributeName: 'slug', AttributeType: 'S' }
  ],
  BillingMode: 'PAY_PER_REQUEST', // or PROVISIONED
  // Optional: Point-in-time recovery
  PointInTimeRecoverySpecification: {
    PointInTimeRecoveryEnabled: true
  }
}
```

**Pros:**
- **Fully managed**: No servers to manage
- **Unlimited scale**: Automatic scaling
- **High availability**: Multi-AZ replication
- **Atomic operations**: UpdateExpression with ADD/SET
- **Low latency**: Single-digit milliseconds
- **Pay per request**: Cost scales with usage
- **Backup built-in**: Point-in-time recovery

**Cons:**
- **AWS lock-in**: Only available on AWS
- **Limited queries**: No complex joins or aggregations
- **Cost at scale**: Can get expensive with high traffic
- **Learning curve**: Different mental model than SQL
- **No local dev**: Need DynamoDB Local or cloud

**Performance:**
- Read: Unlimited (auto-scales)
- Write: Unlimited (auto-scales)
- Latency: 1-5ms (single-digit milliseconds)

**Best for:**
- AWS-based infrastructure
- Variable/unpredictable traffic
- Global scale requirements
- Serverless architecture (Lambda)
- Want fully managed solution

**Cost Example (Pay-per-request):**
```
Pricing (us-east-1):
- Write: $1.25 per million requests
- Read: $0.25 per million requests

Example monthly costs:
1M requests/day (30M/month):
- Reads: 30M * $0.25 = $7.50
- Writes: 0.5M * $1.25 = $0.63
- Storage (10GB): $2.50
Total: ~$10.63/month

10M requests/day (300M/month):
- Reads: 300M * $0.25 = $75
- Writes: 5M * $1.25 = $6.25
- Storage (50GB): $12.50
Total: ~$93.75/month

100M requests/day (3B/month):
- Reads: 3B * $0.25 = $750
- Writes: 50M * $1.25 = $62.50
- Storage (100GB): $25
Total: ~$837.50/month
```

**Provisioned Capacity Mode:**
```
Alternative to pay-per-request for predictable workloads:
- 1 RCU (Read Capacity Unit): 2 eventually consistent reads/sec
- 1 WCU (Write Capacity Unit): 1 write/sec

Example: 100 RCUs + 25 WCUs
- Read: 200 reads/sec = 17.28M reads/day
- Write: 25 writes/sec = 2.16M writes/day
- Cost: ~$15/month (cheaper for steady traffic)
```

---

### Database Comparison Summary

| Feature | PostgreSQL/MySQL | Redis | DynamoDB |
|---------|-----------------|-------|----------|
| **Latency** | 1-5ms | <1ms | 1-5ms |
| **Throughput** | 10K-50K ops/sec | 100K-200K+ ops/sec | Unlimited (auto-scale) |
| **Scaling** | Vertical (limited) | Horizontal (Redis Cluster) | Automatic horizontal |
| **Data Model** | Relational (SQL) | Key-Value | NoSQL (Document) |
| **Consistency** | ACID (Strong) | Eventual (with persistence) | Eventual (or strong reads) |
| **Cost (low traffic)** | $ | $$ | $ |
| **Cost (high traffic)** | $$ | $$$ | $$$$ |
| **Complexity** | Low-Medium | Low | Medium |
| **Managed Option** | AWS RDS, Azure, GCP | AWS ElastiCache, Redis Cloud | DynamoDB (AWS only) |
| **Backup/Recovery** | Excellent | Good (requires config) | Excellent (built-in) |
| **Query Flexibility** | Excellent (SQL) | Limited (key lookups) | Limited (key lookups, GSI) |
| **Development** | Easy (local install) | Easy (local install) | Moderate (needs AWS/Docker) |

---

### Recommendation by Use Case

**Choose PostgreSQL/MySQL if:**
- Starting out or prototyping
- Medium traffic (<1M requests/day)
- Need complex analytics queries
- Budget-conscious
- Want open-source solution
- Need strong ACID guarantees

**Choose Redis if:**
- Very high traffic (>5M requests/day)
- Need sub-millisecond latency
- Simple key-value access pattern
- Can afford memory costs
- Already using Redis for other purposes (caching, pub/sub)

**Choose DynamoDB if:**
- Building on AWS infrastructure
- Need automatic scaling
- Serverless architecture (Lambda)
- Variable/unpredictable traffic
- Want fully managed solution
- Global scale requirements

**Hybrid Approach:**
```
PostgreSQL (persistent) + Redis (cache)
- PostgreSQL: Source of truth for URLs
- Redis: Cache for hot URLs (read-through/write-through)
- Best of both worlds: Performance + Durability
```

**For this URL shortener design, the recommendation is:**
- **Start with PostgreSQL**: Simple, cost-effective, good enough for most use cases
- **Upgrade to Redis**: If you reach >1M requests/day and need lower latency
- **Consider DynamoDB**: If you're all-in on AWS and want serverless

---

## Technology Stack

### Core Application
- **Slug Generation**
  - Library: nanoid
  - Length: 7 characters
  - Collision handling: Retry up to 5 times

- **Database**
  - See "Database Implementation Options" above
  - Atomic operations for count increment
  - Primary key on slug for fast lookups

### AWS Services (for CloudFront Caching Architecture)
- **CloudFront**: CDN for caching redirects at edge locations
- **S3**: Storage for CloudFront access logs
- **Athena**: Serverless SQL queries for log analysis
- **Lambda**: Batch processing to update counts from logs
- **EventBridge**: Scheduled triggers for Lambda functions (hourly/daily)

### Optional Enhancements
- **DynamoDB** or **Redis**: Alternative to traditional database for high-performance lookups
- **CloudWatch**: Monitoring and alerting for the log processing pipeline
- **CloudFront Functions**: Custom logic at edge for advanced use cases

---

## Cloud Deployment Options

Choosing the right deployment strategy depends on your traffic patterns, budget, operational preferences, and cloud provider. Here are the main options:

### Option 1: Serverless (AWS Lambda + API Gateway)

**Architecture:**
```
CloudFront → API Gateway → Lambda → Database
```

**Implementation:**
```typescript
// handler.ts (Lambda function)
import { APIGatewayProxyHandler } from 'aws-lambda';
import { Pool } from 'pg';

const pool = new Pool({
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD
});

export const redirect: APIGatewayProxyHandler = async (event) => {
  const slug = event.pathParameters?.slug;

  if (!slug) {
    return {
      statusCode: 404,
      body: 'Not found'
    };
  }

  try {
    // Get URL from database
    const result = await pool.query(
      'SELECT target_url FROM urls WHERE slug = $1',
      [slug]
    );

    if (!result.rows[0]) {
      return {
        statusCode: 404,
        body: 'Short URL not found'
      };
    }

    const { target_url } = result.rows[0];

    // Increment count (async, don't wait)
    pool.query(
      'UPDATE urls SET count = count + 1 WHERE slug = $1',
      [slug]
    ).catch(err => console.error('Failed to increment count:', err));

    return {
      statusCode: 302,
      headers: {
        'Location': target_url,
        'Cache-Control': 'public, max-age=31536000'
      },
      body: ''
    };
  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      body: 'Internal server error'
    };
  }
};

export const createShortUrl: APIGatewayProxyHandler = async (event) => {
  const { target_url, slug } = JSON.parse(event.body || '{}');

  // Implementation for creating short URLs
  // ... (similar to previous examples)
};
```

**Deployment (AWS SAM):**
```yaml
# template.yaml
AWSTemplateFormatVersion: '2010-09-09'
Transform: AWS::Serverless-2016-10-31

Resources:
  RedirectFunction:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: ./
      Handler: handler.redirect
      Runtime: nodejs18.x
      MemorySize: 512
      Timeout: 10
      Environment:
        Variables:
          DB_HOST: !Ref DBHost
          DB_NAME: urlshortener
          DB_USER: !Ref DBUser
          DB_PASSWORD: !Ref DBPassword
      Events:
        RedirectApi:
          Type: Api
          Properties:
            Path: /{slug}
            Method: get

  CreateFunction:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: ./
      Handler: handler.createShortUrl
      Runtime: nodejs18.x
      Events:
        CreateApi:
          Type: Api
          Properties:
            Path: /shorten
            Method: post
```

**Or using Serverless Framework:**
```yaml
# serverless.yml
service: url-shortener

provider:
  name: aws
  runtime: nodejs18.x
  region: us-east-1
  environment:
    DB_HOST: ${env:DB_HOST}
    DB_NAME: urlshortener
    DB_USER: ${env:DB_USER}
    DB_PASSWORD: ${env:DB_PASSWORD}

functions:
  redirect:
    handler: handler.redirect
    events:
      - http:
          path: /{slug}
          method: get
    memorySize: 512
    timeout: 10

  createShortUrl:
    handler: handler.createShortUrl
    events:
      - http:
          path: /shorten
          method: post
```

**Or using AWS CDK (TypeScript):**

CDK provides type-safe Infrastructure as Code with full IDE support.

```typescript
// lib/url-shortener-stack.ts
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';

export class UrlShortenerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // DynamoDB table for URL storage
    const table = new dynamodb.Table(this, 'UrlTable', {
      tableName: 'urls',
      partitionKey: {
        name: 'slug',
        type: dynamodb.AttributeType.STRING
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY // Change for production
    });

    // Lambda function for redirects
    const redirectFunction = new NodejsFunction(this, 'RedirectFunction', {
      runtime: lambda.Runtime.NODEJS_18_X,
      handler: 'redirect',
      entry: './src/lambda/handler.ts',
      memorySize: 512,
      timeout: cdk.Duration.seconds(10),
      environment: {
        TABLE_NAME: table.tableName
      },
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['aws-sdk']
      }
    });

    // Lambda function for creating short URLs
    const createFunction = new NodejsFunction(this, 'CreateFunction', {
      runtime: lambda.Runtime.NODEJS_18_X,
      handler: 'createShortUrl',
      entry: './src/lambda/handler.ts',
      memorySize: 512,
      timeout: cdk.Duration.seconds(10),
      environment: {
        TABLE_NAME: table.tableName
      },
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['aws-sdk']
      }
    });

    // Grant DynamoDB permissions
    table.grantReadWriteData(redirectFunction);
    table.grantReadWriteData(createFunction);

    // API Gateway
    const api = new apigateway.RestApi(this, 'UrlShortenerApi', {
      restApiName: 'URL Shortener Service',
      description: 'API for URL shortener',
      deployOptions: {
        stageName: 'prod',
        throttlingRateLimit: 1000,
        throttlingBurstLimit: 2000
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS
      }
    });

    // POST /shorten endpoint
    const shortenResource = api.root.addResource('shorten');
    shortenResource.addMethod(
      'POST',
      new apigateway.LambdaIntegration(createFunction)
    );

    // GET /{slug} endpoint
    const slugResource = api.root.addResource('{slug}');
    slugResource.addMethod(
      'GET',
      new apigateway.LambdaIntegration(redirectFunction)
    );

    // S3 bucket for CloudFront access logs
    const logsBucket = new s3.Bucket(this, 'CloudFrontLogsBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{
        expiration: cdk.Duration.days(90)
      }]
    });

    // CloudFront distribution
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: new origins.RestApiOrigin(api),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: new cloudfront.CachePolicy(this, 'CachePolicy', {
          defaultTtl: cdk.Duration.days(365),
          maxTtl: cdk.Duration.days(365),
          minTtl: cdk.Duration.seconds(0)
        }),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL
      },
      enableLogging: true,
      logBucket: logsBucket,
      logFilePrefix: 'cloudfront/'
    });

    // Outputs
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: api.url,
      description: 'API Gateway URL'
    });

    new cdk.CfnOutput(this, 'CloudFrontUrl', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'CloudFront Distribution URL'
    });

    new cdk.CfnOutput(this, 'TableName', {
      value: table.tableName,
      description: 'DynamoDB table name'
    });

    new cdk.CfnOutput(this, 'LogsBucket', {
      value: logsBucket.bucketName,
      description: 'CloudFront logs S3 bucket'
    });
  }
}
```

**CDK App Entry Point:**
```typescript
// bin/url-shortener.ts
#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { UrlShortenerStack } from '../lib/url-shortener-stack';

const app = new cdk.App();

new UrlShortenerStack(app, 'UrlShortenerStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1'
  },
  description: 'URL Shortener with Lambda, API Gateway, DynamoDB, CloudFront'
});
```

**Package.json:**
```json
{
  "name": "url-shortener-cdk",
  "version": "1.0.0",
  "scripts": {
    "build": "tsc",
    "cdk": "cdk",
    "deploy": "cdk deploy",
    "destroy": "cdk destroy",
    "synth": "cdk synth",
    "diff": "cdk diff"
  },
  "devDependencies": {
    "@types/node": "^20.10.0",
    "aws-cdk": "^2.120.0",
    "ts-node": "^10.9.2",
    "typescript": "^5.3.3"
  },
  "dependencies": {
    "aws-cdk-lib": "^2.120.0",
    "constructs": "^10.3.0",
    "source-map-support": "^0.5.21"
  }
}
```

**CDK Commands:**
```bash
# Install CDK globally
npm install -g aws-cdk

# Bootstrap (first time only)
cdk bootstrap aws://ACCOUNT-ID/REGION

# Synthesize CloudFormation
cdk synth

# View changes
cdk diff

# Deploy
cdk deploy

# Destroy
cdk destroy
```

**CDK with RDS (Alternative):**
```typescript
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

// In constructor:
const vpc = new ec2.Vpc(this, 'Vpc', { maxAzs: 2 });

const database = new rds.DatabaseInstance(this, 'Database', {
  engine: rds.DatabaseInstanceEngine.postgres({
    version: rds.PostgresEngineVersion.VER_15
  }),
  instanceType: ec2.InstanceType.of(
    ec2.InstanceClass.T3,
    ec2.InstanceSize.MICRO
  ),
  vpc,
  credentials: rds.Credentials.fromGeneratedSecret('postgres'),
  databaseName: 'urlshortener'
});

// Lambda functions need vpc and vpcSubnets
const redirectFunction = new NodejsFunction(this, 'RedirectFunction', {
  // ... other props
  vpc,
  vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
  environment: {
    DB_HOST: database.dbInstanceEndpointAddress,
    DB_SECRET_ARN: database.secret?.secretArn || ''
  }
});

database.connections.allowFrom(redirectFunction, ec2.Port.tcp(5432));
database.secret?.grantRead(redirectFunction);
```

**CDK Testing:**
```typescript
// test/url-shortener.test.ts
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { UrlShortenerStack } from '../lib/url-shortener-stack';

test('Lambda Functions Created', () => {
  const app = new cdk.App();
  const stack = new UrlShortenerStack(app, 'TestStack');
  const template = Template.fromStack(stack);

  template.resourceCountIs('AWS::Lambda::Function', 2);
});

test('DynamoDB Table Created', () => {
  const app = new cdk.App();
  const stack = new UrlShortenerStack(app, 'TestStack');
  const template = Template.fromStack(stack);

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'urls'
  });
});
```

**CDK Advantages:**
- **Type safety**: Full TypeScript with autocomplete
- **Testing**: Unit test infrastructure
- **Reusable**: Create custom constructs
- **No YAML**: Pure TypeScript
- **Cross-stack refs**: Share resources easily

**Pros:**
- **No server management**: Zero infrastructure to maintain
- **Auto-scaling**: Handles 0 to millions of requests automatically
- **Pay per use**: Only pay for actual requests (no idle cost)
- **Fast deployment**: Deploy in seconds with SAM/Serverless
- **Built-in HA**: Multi-AZ by default

**Cons:**
- **Cold starts**: 100-500ms for first request
- **Lambda limits**: 15 min timeout, 10 GB memory max
- **Connection pooling**: Difficult with database connections
- **Vendor lock-in**: AWS-specific code
- **Cost at scale**: Can get expensive at very high traffic

**Performance:**
- Latency: 10-100ms (cold start: 100-500ms)
- Throughput: Unlimited (auto-scales)
- Concurrent executions: 1,000 (default), can increase to 10,000+

**Cost Example:**
```
AWS Lambda Pricing (us-east-1):
- $0.20 per 1M requests
- $0.0000166667 per GB-second

1M requests/day (512 MB, 100ms avg):
- Request charges: 30M * $0.20 = $6/month
- Compute charges: 30M * 0.1s * 0.5GB * $0.0000166667 = $25/month
Total: ~$31/month

10M requests/day:
- Request charges: 300M * $0.20 = $60/month
- Compute charges: $250/month
Total: ~$310/month

Plus: API Gateway (~$3.50 per million requests)
```

**Best for:**
- Variable/unpredictable traffic
- Starting out (low initial costs)
- AWS ecosystem
- Want zero infrastructure management

---

### Option 2: Containers (Docker + ECS/Kubernetes)

**Architecture:**
```
CloudFront → Load Balancer → Container Cluster (ECS/EKS/Kubernetes) → Database
```

**Dockerfile:**
```dockerfile
FROM node:18-alpine

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy application code
COPY . .

# Build TypeScript
RUN npm run build

# Expose port
EXPOSE 3000

# Start application
CMD ["node", "dist/index.js"]
```

**Application (Express):**
```typescript
// index.ts
import express from 'express';
import { Pool } from 'pg';

const app = express();
const port = process.env.PORT || 3000;

const pool = new Pool({
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  max: 20 // Connection pool size
});

app.get('/:slug', async (req, res) => {
  const { slug } = req.params;

  try {
    const result = await pool.query(
      'SELECT target_url FROM urls WHERE slug = $1',
      [slug]
    );

    if (!result.rows[0]) {
      return res.status(404).send('Not found');
    }

    const { target_url } = result.rows[0];

    // Increment count (fire and forget)
    pool.query(
      'UPDATE urls SET count = count + 1 WHERE slug = $1',
      [slug]
    ).catch(err => console.error('Failed to increment:', err));

    res.set('Cache-Control', 'public, max-age=31536000');
    res.redirect(302, target_url);
  } catch (error) {
    console.error('Error:', error);
    res.status(500).send('Internal server error');
  }
});

app.post('/shorten', async (req, res) => {
  // Implementation for creating short URLs
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
```

**ECS Task Definition:**
```json
{
  "family": "url-shortener",
  "containerDefinitions": [
    {
      "name": "url-shortener",
      "image": "your-registry/url-shortener:latest",
      "memory": 512,
      "cpu": 256,
      "portMappings": [
        {
          "containerPort": 3000,
          "protocol": "tcp"
        }
      ],
      "environment": [
        {
          "name": "DB_HOST",
          "value": "your-rds-endpoint"
        }
      ],
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": {
          "awslogs-group": "/ecs/url-shortener",
          "awslogs-region": "us-east-1"
        }
      }
    }
  ]
}
```

**Kubernetes Deployment:**
```yaml
# deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: url-shortener
spec:
  replicas: 3
  selector:
    matchLabels:
      app: url-shortener
  template:
    metadata:
      labels:
        app: url-shortener
    spec:
      containers:
      - name: url-shortener
        image: your-registry/url-shortener:latest
        ports:
        - containerPort: 3000
        env:
        - name: DB_HOST
          valueFrom:
            secretKeyRef:
              name: db-credentials
              key: host
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "500m"
        livenessProbe:
          httpGet:
            path: /health
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: url-shortener
spec:
  type: LoadBalancer
  ports:
  - port: 80
    targetPort: 3000
  selector:
    app: url-shortener
```

**Pros:**
- **Consistent environment**: Same container everywhere
- **No cold starts**: Always-on instances
- **Better connection pooling**: Persistent database connections
- **Portable**: Run on any cloud or on-prem
- **Full control**: Custom runtime, system packages

**Cons:**
- **Always-on cost**: Pay even with no traffic
- **Management overhead**: Need to configure scaling, health checks
- **More complex**: Requires container orchestration knowledge
- **Slower deployment**: Minutes vs seconds

**Performance:**
- Latency: 5-20ms (no cold starts)
- Throughput: Depends on instance count and size
- Scaling: Minutes (need to start new containers)

#### Cost Comparison: ECS Fargate vs Kubernetes

**Option 2A: AWS ECS Fargate**

Fully managed container orchestration without managing servers.

**Pricing (us-east-1):**
```
Fargate Pricing:
- vCPU: $0.04048 per vCPU per hour
- Memory: $0.004445 per GB per hour

Example: 3 tasks (0.25 vCPU, 0.5 GB each):
- vCPU: 3 * 0.25 * $0.04048 * 730 hrs = $22.26/month
- Memory: 3 * 0.5 * $0.004445 * 730 hrs = $4.87/month
- Load Balancer (ALB): ~$16/month
Total: ~$43/month (always running)

For 1M requests/day: ~$43/month
For 10M requests/day: ~$43-100/month (scale to 6-10 tasks)
```

**ECS Fargate Pros:**
- No server management (fully managed)
- Pay only for what you use
- Integrated with AWS ecosystem
- Simple to configure

**ECS Fargate Cons:**
- AWS-specific (vendor lock-in)
- More expensive than EC2-based solutions
- Limited to AWS regions

**Best for:**
- AWS-only deployments
- Want managed containers without K8s complexity
- Small to medium scale

---

**Option 2B: Kubernetes (AWS EKS)**

Industry-standard container orchestration, portable across clouds.

**Pricing (us-east-1):**
```
EKS Control Plane:
- $0.10 per hour = ~$73/month

EKS with Fargate (worker nodes):
- Control plane: $73/month
- Fargate pods: Same as Fargate pricing above
- Total for 3 pods: $73 + $27 + $16 (ALB) = ~$116/month

EKS with EC2 (worker nodes):
- Control plane: $73/month
- 2x t3.small EC2: 2 * $15 = $30/month
- Load Balancer: ~$16/month
Total: ~$119/month (can handle 1M-10M requests)

EKS with EC2 Reserved Instances (1-year):
- Control plane: $73/month
- 2x t3.small (reserved): 2 * $9 = $18/month
- Load Balancer: ~$16/month
Total: ~$107/month

For higher traffic (10M+ requests/day):
- Control plane: $73/month
- 3-5x t3.medium (reserved): 5 * $18 = $90/month
- Load Balancer: ~$16/month
Total: ~$179/month
```

**EKS Pros:**
- **Portable**: Can migrate to GCP (GKE) or Azure (AKS)
- Industry-standard (Kubernetes)
- Rich ecosystem (Helm, operators, etc.)
- Advanced features (StatefulSets, DaemonSets, etc.)
- Multi-cloud strategy

**EKS Cons:**
- More expensive (control plane cost)
- Steeper learning curve
- More complex to configure
- Need Kubernetes expertise

**Best for:**
- Multi-cloud strategy
- Large organizations with K8s expertise
- Need advanced orchestration features
- Planning to scale significantly

---

**Option 2C: Self-Managed Kubernetes (on EC2)**

Run Kubernetes yourself on EC2 instances (no EKS).

**Pricing (us-east-1):**
```
3x t3.small EC2 (1 master, 2 workers):
- On-demand: 3 * $15 = $45/month
- Reserved (1-year): 3 * $9 = $27/month
- Reserved (3-year): 3 * $6 = $18/month
- Load Balancer: ~$16/month

Total:
- On-demand: ~$61/month
- Reserved (1-year): ~$43/month
- Reserved (3-year): ~$34/month
```

**Self-Managed K8s Pros:**
- Cheapest Kubernetes option
- Full control over cluster
- No control plane cost

**Self-Managed K8s Cons:**
- You manage everything (upgrades, patches, HA)
- High operational overhead
- Need deep Kubernetes expertise
- Responsible for cluster availability

**Best for:**
- Cost optimization (have K8s team)
- Need full control
- On-prem or hybrid cloud

---

**Container Deployment Summary:**

| Option | Monthly Cost (low traffic) | Monthly Cost (high traffic) | Management | Portability |
|--------|---------------------------|----------------------------|------------|-------------|
| ECS Fargate | $43 | $100 | Easiest | AWS only |
| EKS + Fargate | $116 | $200+ | Easy | Multi-cloud |
| EKS + EC2 | $119 (on-demand) | $179 | Medium | Multi-cloud |
| EKS + EC2 (reserved) | $107 | $150 | Medium | Multi-cloud |
| Self-managed K8s | $34-61 | $80-150 | Hardest | Multi-cloud |

**Best for:**
- **ECS Fargate**: AWS-only, want simplicity
- **EKS**: Multi-cloud strategy, have K8s expertise
- **Self-managed K8s**: Maximum cost optimization, have dedicated DevOps team

---

### Option 3: Traditional VMs (EC2, Compute Engine, Azure VMs)

**Architecture:**
```
CloudFront → Load Balancer → EC2 Auto Scaling Group → Database
```

**User Data (EC2 Launch Script):**
```bash
#!/bin/bash
# Update system
yum update -y

# Install Node.js
curl -fsSL https://rpm.nodesource.com/setup_18.x | bash -
yum install -y nodejs

# Install PM2 for process management
npm install -g pm2

# Clone application
cd /home/ec2-user
git clone https://github.com/your-repo/url-shortener.git
cd url-shortener

# Install dependencies
npm ci --only=production

# Build application
npm run build

# Start with PM2
pm2 start dist/index.js -i max --name url-shortener
pm2 startup
pm2 save

# Setup nginx as reverse proxy
yum install -y nginx
cat > /etc/nginx/conf.d/url-shortener.conf <<EOF
server {
    listen 80;
    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
    }
}
EOF
systemctl start nginx
systemctl enable nginx
```

**Pros:**
- **Full control**: Complete OS access
- **Cheapest at scale**: Reserved instances very cost-effective
- **Maximum flexibility**: Install anything
- **Predictable performance**: Dedicated resources

**Cons:**
- **Most management**: OS updates, security patches, monitoring
- **Manual scaling**: Need to configure auto-scaling
- **Overhead**: Pay for entire VM (CPU, memory, disk)
- **Slower deployment**: Minutes to launch instances

**Performance:**
- Latency: 5-20ms
- Throughput: Depends on instance size
- Scaling: 2-5 minutes (boot time)

**Cost Example (AWS EC2):**
```
t3.small (2 vCPU, 2 GB):
- On-demand: $0.0208/hour = ~$15/month
- 1-year reserved: $0.0125/hour = ~$9/month
- 3-year reserved: $0.0084/hour = ~$6/month

Load Balancer: ~$16/month

For high availability (2-3 instances):
- On-demand: ~$60/month
- Reserved (3-year): ~$34/month

Can handle millions of requests/day on 2-3 t3.small instances
```

**Best for:**
- High consistent traffic
- Long-term deployment (use reserved instances)
- Need full OS control
- Cost optimization at scale

---

### Option 4: Platform as a Service (Heroku, Railway, Render, Fly.io)

**Architecture:**
```
Platform's CDN → Platform's Router → Your Application → Database
```

**Heroku Example:**
```bash
# Install Heroku CLI
heroku login

# Create app
heroku create url-shortener

# Add PostgreSQL
heroku addons:create heroku-postgresql:mini

# Deploy
git push heroku main

# Scale
heroku ps:scale web=2
```

**Procfile:**
```
web: node dist/index.js
```

**Render (render.yaml):**
```yaml
services:
  - type: web
    name: url-shortener
    env: node
    buildCommand: npm install && npm run build
    startCommand: node dist/index.js
    envVars:
      - key: DATABASE_URL
        fromDatabase:
          name: urlshortener
          property: connectionString

databases:
  - name: urlshortener
    plan: starter
```

**Pros:**
- **Easiest deployment**: git push to deploy
- **Managed everything**: Platform handles infra, scaling, SSL
- **Great DX**: Built-in logging, metrics, rollbacks
- **Fast setup**: Minutes from code to production

**Cons:**
- **Expensive**: 2-3x cost of other options
- **Less control**: Limited customization
- **Vendor lock-in**: Platform-specific features
- **Resource limits**: May hit platform constraints

**Cost Example:**
```
Heroku:
- Hobby dyno: $7/month (sleeps after 30min)
- Standard 1X: $25/month per dyno
- Standard 2X: $50/month per dyno
- PostgreSQL Mini: $5/month

Minimum production setup (2 dynos + DB):
- $25 * 2 + $5 = ~$55/month

Render:
- Starter: $7/month
- Standard: $25/month
- Pro: $85/month

Railway:
- $5 starting, usage-based
- ~$20-50/month typical
```

**Best for:**
- Rapid prototyping
- Small to medium projects
- Teams without DevOps expertise
- Want to focus on code, not infrastructure

---

### Deployment Comparison Summary

| Factor | Serverless (Lambda) | Containers (ECS/K8s) | VMs (EC2) | PaaS (Heroku/Render) |
|--------|-------------------|---------------------|-----------|---------------------|
| **Setup Time** | Minutes | Hours | Hours | Minutes |
| **Ops Overhead** | Minimal | Medium | High | Minimal |
| **Cost (low traffic)** | $ | $$ | $$ | $$$ |
| **Cost (high traffic)** | $$$ | $$ | $ | $$$$ |
| **Scaling** | Instant | Minutes | Minutes | Instant |
| **Cold Starts** | Yes (100-500ms) | No | No | No |
| **Portability** | Low | High | Medium | Low |
| **Learning Curve** | Medium | High | Low | Very Low |
| **Best Traffic Pattern** | Variable/Spiky | Consistent | High/Steady | Low-Medium |

---

### Recommendation by Scenario

**Starting Out / MVP:**
- Use **PaaS (Heroku/Render)** for speed and simplicity
- Cost: ~$25-50/month
- Can handle 100K-1M requests/day

**Moderate Traffic (1M-10M requests/day):**
- Use **Serverless (Lambda)** if traffic is variable
- Use **Containers (ECS)** if traffic is steady
- Cost: ~$50-300/month

**High Traffic (>10M requests/day):**
- Use **VMs (EC2)** with reserved instances
- Or **Containers (ECS)** with auto-scaling
- Cost: ~$100-500/month (much cheaper at scale)

**Enterprise / Multi-Cloud:**
- Use **Kubernetes** for portability
- Works on AWS (EKS), GCP (GKE), Azure (AKS)
- Cost varies, but offers most flexibility

**Hybrid Approach:**
```
CloudFront (edge caching)
    ↓
Lambda@Edge (routing/auth)
    ↓
ECS/EC2 (application)
    ↓
RDS/DynamoDB (database)
```

This combines the best of each: edge caching, serverless routing, and reliable compute.

---

## Summary

This design document outlines three architectural approaches for a URL shortener service:

### 1. Recommended: CloudFront Caching with Log-Based Counting (Option B)
- Provides millisecond-level redirect performance through edge caching
- Scales to handle millions of requests without origin load
- Reduces costs through efficient caching strategy
- Enables rich analytics through CloudFront access logs
- Trade-off: Counts updated in batches (minutes to hours delay)

### 2. Alternative: Real-Time Counting (Option A)
- Simpler implementation for low-traffic use cases
- Real-time count accuracy
- Higher costs and slower performance at scale

### 3. Alternative: API Gateway Caching (Option C)
- Regional caching (single AWS region)
- Built into API Gateway (no additional service)
- Limited to 1-hour TTL
- Best for traditional APIs with short cache needs
- Not recommended for URL shorteners (higher latency, higher cost)

The recommended architecture uses `nanoid` for slug generation, atomic database operations for safe count updates, and AWS serverless services (CloudFront, S3, Athena, Lambda) for scalable log processing.