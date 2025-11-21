# Fullstack Engineer Interview - Coding Challenge
**Time Allocation: 30 minutes**

## Problem: URL Shortener Service

Build a URL shortening service (like bit.ly or tinyurl) with a REST API in Go.

## Business Context

**LinkShort** is launching a new service for their marketing team. The team needs to:

1. **Create short links**: Take long marketing URLs like `https://example.com/campaigns/2025/spring-sale?utm_source=email&utm_campaign=promo` and turn them into short, memorable links like `http://short.link/x7k2m`

2. **Share the links**: Distribute these short links via email, social media, and print materials. When users click them, they should be instantly redirected to the original destination.

3. **Track performance**: See how many times each link has been visited to measure campaign effectiveness.

4. **Custom branding** (nice to have): Sometimes the marketing team wants custom short codes like `http://short.link/spring2025` instead of random codes.

The service needs to handle thousands of concurrent users clicking links at the same time, especially during campaign launches.

## Your Task

Design and implement the HTTP API endpoints and backend logic for this service. Think through:

- What API endpoints would you create to support these use cases?

-- one endpoint to create the short link
POST http://short.link/
-- one endpoint for the short link that returns a location redirect. 
GET http://short.link/{slug}
- if expired, return 404
- increment count
- return location redirect with value. 


- What data needs to be stored and how would you structure it?

simple object store
key - hash
value - full url
count - number of times it has been accessed. 
expiration date - not a ttl. 



- How would you ensure the service works correctly under concurrent load?
-- 

- How would you handle edge cases and errors?
-- 2 simultanious create with same key.
   - atomic create, second guy who gets there looses. 



Implement your solution in Go. You can use the standard library or lightweight frameworks. In-memory storage is fine—no database required.

## Deliverables

1. Working HTTP service that can be run and tested
2. Clean, production-quality Go code
3. Be ready to discuss scaling, trade-offs, and production considerations

## Starting Point

Choose either Go or TypeScript:

### Go

```go
package main

import (
  "net/http"
)

func main() {
  // TODO: Set up your HTTP handlers and start the server
  http.ListenAndServe(":8080", nil)
}
```

### TypeScript (Node.js)

```typescript
import express from 'express';

const app = express();
app.use(express.json());

// TODO: Set up your routes

const PORT = 8080;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
```

## Testing Your Service

Run your server and test with curl:

```bash
# Test creating a short URL
curl -X POST http://localhost:8080/shorten \
  -H "Content-Type: application/json" \
  -d '{"url": "https://github.com/golang/go"}'

# Test redirect (use -L to follow redirects, -I to see headers only)
curl -I http://localhost:8080/abc123

# Test with -L to follow the redirect
curl -L http://localhost:8080/abc123
```

---

**Focus on a working solution that demonstrates good system design and coding practices.**




## Running Express + PostgreSQL on CoderPad

This pad is running a NodeJS Express application, with a built-in connection to a PostgreSQL database.  We've also installed Sequelize, which is a promise-based ORM tool to make it easy to interact with the database.  Changes are automatically applied as you type them, and you can add as many files to the project as you need.

To get started, edit the `src/server.ts` file, and query your API to see the response.

### Accessing your API

We've installed `curl` in the container running your application, so you can make requests to your API directly from the Shell.  For instance, you can run `curl 127.0.0.1:3000/test` to see your server's output.

### TypeScript

The app is pre-configured to support TypeScript, but you can define .js files instead if you prefer.  Compilation and type checks are handled by [SWC](https://swc.rs/), a Rust-based platform for compilation and bundling that greatly decreases compilation time.

### IntelliSense

IntelliSense is running across your entire project, allowing you to see when there are syntax errors or to get quick hints for how to resolve errors or TypeScript issues.

### Shell

A shell is provided to you so you can inspect your container in more detail.  The shell can be used to install NPM packages using `npm install <package>`.  In addition to installing packages, the shell can be used for executing a test suite if you have one defined.

**Note: while it's possible to edit files directly from the shell, we recommend using the editor to make your changes.  That way, other people in the Pad can see your changes as they're being made.**

### Container Limits

The container running your application has a few limitations.  Currently, we don't limit your CPU usage, though this may change in future.  In addition to CPU, we monitor the network bandwidth that is consumed, and limit you to 75mb for the duration of the container.  Finally, we limit the amount of memory accessible to each container to 0.5 GB.

