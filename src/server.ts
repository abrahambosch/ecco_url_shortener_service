import express from 'express'
import { Sequelize } from 'sequelize'
import { initUser } from './models/User'
import crypto from 'crypto';
import { hasUncaughtExceptionCaptureCallback } from 'process';



console.log('Starting application')

const sequelize = new Sequelize({
  dialect: 'postgres',
  database: 'postgres',
  username: 'postgres',
  password: 'postgres',
  host: '127.0.0.1',
  port: 5432,
  // Uncomment if you don't want to see the executed SQL requests in the logs
  // logging: false,
})

// Uncomment this if you want to create the User table
// initUser(sequelize)

const sequelizeReady = sequelize.sync({ alter: true })

const app = express()

app.use(express.json()); // For JSON payloads
app.use(express.urlencoded({ extended: true })); // For URL-encoded payloads


function getExpiration(): string {
  // business rules 
  return new Date(new Date().setFullYear(new Date().getFullYear() + 1)).toISOString();
}

function generateUniqueHash(url, keyStore): string {
  const time = new Date().getTime();
  for (var i=1; i<100; i++) {
    const hash = crypto.createHash('md5').update(`${url}${time}${i}`).digest('hex');
    if (hash in keyStore) {
      return hash;
    }
  }
  throw new Error("unable to produce a unique hash");
  
}

// app.get('/:slug', async (req, res) => {
//   //await sequelizeReady
//   // const [results] = await sequelize.query(`SELECT 'Hello World!' AS "data";`)
//   res.send(req)
// })

interface KeyStoreObj {
  value: string;
  exp: string;
  count: number;
}
const keyStore: Record<string, KeyStoreObj> = {};

const baseUrl = "http://localhost:3000";


app.post('/', async (req, res) => {
  
  const { url="", slug="" } = req.body;

  if (!url) {
    res.status(404).json({ message: "Url is required" });
    return;
  }

  let actualSlug = slug;

  // clould check permissions if the user is allowed to suggest the slug

  if (!slug) {
    // generate slug
    actualSlug = generateUniqueHash(url, keyStore);
  }

  if (slug in keyStore) {
    res.status(400).json({ message: "specified slug already exists" });
    return;
  }

  keyStore[slug] = {
    value: url,
    exp: getExpiration(),
    count: 0
  }

  const fullUrl = `${baseUrl}/${actualSlug}`;

  /// create short slug

  // make sure it doesn't exist already

  // retuen the url  


  res.json({ url: fullUrl });
});


app.get('/:slug', async (req, res) => {

  const { slug } = req.params;

  if (!slug) {
    res.status(404).json({ message: "Slug is required" });
    return;
  }
  // lookup by slug
  if (!(slug in keyStore)) {
      res.status(404).json({ message: "Not Found" });
      return;
  }
  if (new Date(keyStore[slug].exp).getTime() < new Date().getTime()) {
    res.status(404).json({ message: "Not Found" });
    return;
  }

  // check that the value is not equal to the same url - avoid endless redirect. 
  //if (keyStore[slug].value)

  res.redirect(301, keyStore[slug].value);
});

app.use(express.static('static'))

const port = 3000
const server = app.listen(port, () => {
  console.log(`App listening on port ${port}`)
})

const shutdown = async () => {
  server.close()
  await sequelize.close()
}

process.once('SIGTERM', async function () {
  console.log('Stopping application')
  await shutdown()
  process.exit()
})




