# Study Agri — Server

The API for **Study Agri**. It handles authentication, farm records, cattle, rations, feed ingredient prices, concentrated feed recipes and farm photos, and calculates the daily and total feeding cost of every animal.

This repository is the Express backend. The web app is in [study-agri-client](https://github.com/mobarok6042/study-agri-client).

## Features

- **Authentication** with Better Auth: email/password and Google sign-in, sessions stored in MongoDB
- **Farm records** with a profile, display and cover photos and a photo gallery
- **Cattle** (cows and goats): add, list, view, sell; per-animal photo; dated weight log
- **Rations** per animal, saved as versions so past costs never change. Each item is fodder, an ingredient, or a concentrated feed
- **Cost engine:** each day's cost uses the food weight for that day and the ingredient prices in effect on that date, plus a fixed daily extra (Tk 50). The total starts from the buying price.
- **Ingredient prices** with dated history. A back-dated price does not replace the current one.
- **Concentrated feeds** built from granular and supplement ingredients (granular must total 100%; fodder is rejected), removed with a soft delete so past costs still add up

## Tech stack

- Node.js 20+ (ES modules)
- Express 5
- Better Auth 1.x with the MongoDB adapter
- MongoDB (MongoDB Atlas recommended)
- Cloudinary for photo hosting

Two MongoDB databases are used: one for sign-in data (`MONGODB_DB`, default `user`) and one for farm data (`FARMS_DB`, default `farms`).

## Project structure

```
src/
├── index.js           Express app, middleware, health check and startup
├── env.js             Checks required environment variables before anything else starts
├── auth.js            Better Auth and MongoDB client setup
├── farm-routes.js     Farm, cattle, ration, ingredient, meal and photo routes and the cost engine
├── contact-routes.js  Contact form endpoint (POST /api/contact)
├── mailer.js          Brevo email sending (password reset, contact form)
└── breeds.js          Allowed cattle and goat breeds
scripts/               Smoke test and API test scripts (see Testing)
vercel.json            Vercel serverless deployment
render.yaml            Render blueprint (alternative deployment)
```

## Getting started

### Prerequisites

- Node.js 20 or newer
- A MongoDB Atlas cluster, with your IP address allowed under Network Access
- A Google OAuth client, if you want Google sign-in
- A Cloudinary account (free plan is fine), if you want photo uploads

### Install and run

```bash
npm install
cp .env.example .env     # then fill in the values
npm run dev              # starts with auto-reload
```

The API listens on `PORT` (default `3000`; the example file uses `4000`). Check it with:

```bash
curl http://localhost:4000/api/health
# {"ok":true}
```

## Configuration

Copy `.env.example` to `.env` for local development. In production, set the same variables in your hosting dashboard. Never commit `.env`.

| Variable | Required | Description |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `MONGODB_DB` | Yes | Database for sign-in data, for example `user` |
| `FARMS_DB` | No | Database for farm data. Default `farms` |
| `BETTER_AUTH_SECRET` | Yes | Long random string used to sign sessions |
| `BETTER_AUTH_URL` | Yes | Public URL of the **client** site. Auth requests are proxied through it |
| `CLIENT_ORIGIN` | Yes | Client origin allowed to make authenticated requests |
| `GOOGLE_CLIENT_ID` | For Google sign-in | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | For Google sign-in | Google OAuth client secret |
| `CLOUDINARY_URL` | For photos | `cloudinary://<api_key>:<api_secret>@<cloud_name>`, from the Cloudinary dashboard |
| `BREVO_API_KEY` | For email | Brevo API key. Sends password reset links and contact messages |
| `BREVO_SENDER_EMAIL` | For email | Sender address verified in Brevo |
| `BREVO_SENDER_NAME` | No | Sender name shown in emails. Default `Study Agri` |
| `CONTACT_TO_EMAIL` | For contact form | Inbox that receives contact form messages |
| `PORT` | No | Port to listen on. Hosts usually set this for you |
| `SMOKE_PASSWORD` | For tests | Password for the test user used by the scripts |

The server stops at startup and lists any missing required variables.

### Google sign-in

Register this redirect URI in Google Cloud Console, with `BETTER_AUTH_URL` set to your client's public URL:

```
<BETTER_AUTH_URL>/api/auth/callback/google
```

## API overview

All routes are under `/api`. Routes marked *auth* need a signed-in session.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Health check |
| ALL | `/auth/*` | Better Auth routes (sign up, sign in, sign out, Google) |
| GET | `/me` | Current user *(auth)* |
| GET, POST | `/farm` | Read or create the farm *(auth)* |
| GET, POST | `/animals` | List animals (`?type=cow\|goat`) or add one *(auth)* |
| GET | `/animals/:id` | Animal detail: daily costs, feed by item, ration, weights *(auth)* |
| POST | `/animals/:id/sell` | Record a sale *(auth)* |
| POST | `/animals/:id/weights` | Add a weight entry *(auth)* |
| PUT, DELETE | `/animals/:id/photo` | Set or remove an animal's photo *(auth)* |
| GET, PUT | `/rations` | Read or save an animal's ration (`?animalId=`) *(auth)* |
| GET, PUT | `/ingredients` | List ingredients or save a dated price *(auth)* |
| GET | `/ingredients/history` | Price history with optional name and date filters *(auth)* |
| GET, POST | `/meals` | List or create concentrated feeds (`?type=`) *(auth)* |
| DELETE | `/meals/:id` | Soft-delete a concentrated feed *(auth)* |
| GET, POST, DELETE | `/photos` | Farm photo gallery *(auth)* |

## Testing

Start the server first, then run the tests in a second terminal.

```bash
npm run smoke                              # sign-up and sign-in check
node --env-file=.env scripts/farm-api-test.js
node --env-file=.env scripts/cattle-api-test.js
node --env-file=.env scripts/price-api-test.js
node --env-file=.env scripts/photo-api-test.js
```

The scripts use a test account (`smoke@example.com`, password from `SMOKE_PASSWORD`) and clean up the records they create. They use `PORT` to find the server, so set it if the server is not on the default port. The photo scripts need a valid `CLOUDINARY_URL`.

## Deployment

**Vercel** (used for the current deployment): `vercel.json` builds `src/index.js` as a serverless function and routes every request to it. Add the variables above in the Vercel project settings.

**Render** (alternative): `render.yaml` is a Blueprint with the build and start commands, the health check path and the variables marked for entry in the dashboard.

On either host:
- Allow the host's outbound IP addresses in MongoDB Atlas Network Access.
- Set `BETTER_AUTH_URL` and `CLIENT_ORIGIN` to the client's public URL, not the API's.

## Security notes

- Never commit `.env` or any file containing secrets. `.gitignore` excludes them.
- Rotate any secret that has been shared in chat, email or a screenshot.
- Photos are stored on Cloudinary (folder `study-agri`). Only the image URL and a delete reference (`cloudinary:<public_id>`) are saved in MongoDB. Photos uploaded earlier to imgbb keep working; their delete field holds the old imgbb link.

## Author

Developed by [Mobarok hossen](https://mhossen.dev).
