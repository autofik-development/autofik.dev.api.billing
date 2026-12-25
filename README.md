<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Internal routes for the SOS service

SOS calls billing **directly**, server to server - not through the customer
gateway. Keep `/internal/*` off the public ingress. Both routes need the
`X-Service-Key` header equal to `SOS_SERVICE_KEY` (unset = 401 for everyone).
That value is the same on every call, so the caller reads it from its own env
once and sets it in the HTTP client - not at each call site - exactly as this
service does when it calls the plan service. `verify` additionally needs a
`userRole` query parameter, which varies per customer. `userId` is the
customer's SSO **uuid**, which SOS gets from SSO verify-token.

1. **Before the job** - `GET /internal/billings/verify?userId=<uuid>&userRole=<role>`
   cuts nothing. It needs the **`userRole`** query parameter: the customer's
   SSO role as SOS resolved it, e.g. `GARAGE` (1-64 characters, a letter then
   `A-Z a-z 0-9 _ -`). Billing keeps no role of its own on the request, so it
   is required - missing or blank is `400` - and its value comes back as
   `userRole`, uppercased. `canUse` is `true` only when the latest billing is
   PAID, not expired and has at least 1 token. No paid billing is still `200`,
   with `billingId`/`planId`/`tier` `null` and `canUse: false`.

   ```
   GET /internal/billings/verify?userId=<uuid>&userRole=GARAGE
   X-Service-Key: <SOS_SERVICE_KEY>   # from env, set once in the client
   # userRole is per customer, from SSO verify-token
   ```

   ```json
   { "status": "success", "code": "BILLING_VERIFY_SUCCESS",
     "data": { "userId": "…", "billingId": "…", "planId": "plan_pro", "tier": "Pro",
               "userRole": "GARAGE", "tokenBalance": 12, "expired": false,
               "canUse": true } }
   ```

   | Status | When (nothing is cut) |
   |---|---|
   | 400 | `userId` not a uuid; `userRole` missing, blank or malformed |
   | 401 | missing or wrong `X-Service-Key` |
   | 403 | the role does not match the one stored on the customer's billing |

   **Role check.** Billing stores the customer's role on the billing row, taken
   from `userRole` on the `subscription.approved` event, and refuses a verify
   whose `userRole` describes a different kind of account. Services spell roles
   differently - subscription stores `GARAGE`/`MECHANIC`/`CUSTOM`, SOS collapses
   those to `MECHANIC`/`USER` - so the check compares role *families*
   (`src/utils/user-role.util.ts`): `GARAGE`, `MECHANIC`, `SINGLE-GARAGE` and
   `MULTIPLE-GARAGE` are one family, `USER`, `CUSTOM` and `CUSTOMER` the other.
   A spelling billing does not know must match literally. Rows that carry no
   role - every row written before this shipped, and any event sent without
   `userRole` - are let through, so the check only tightens as rows are
   rewritten by a new approval, renewal or plan change.

2. **After the job completed** - `POST /internal/billings/tokens/consume` with
   `{ "userId": "<uuid>", "requestId": "<SOS job id>", "userRole": "GARAGE", "amount": 20 }`
   deducts the requested positive integer amount and returns the new balance.
   The amount is required. Unlimited plans deduct zero. A retry with
   the same `requestId` and amount returns the original result with
   `alreadyProcessed: true`. The cut is one atomic Mongo
   update, so concurrent jobs can never take more tokens than there are.
   Billing then publishes `billing.tokens_consumed` with the new balance.

   | Status | When (nothing is cut) |
   |---|---|
   | 400 | `userId` not a uuid, `requestId` missing or invalid, or role or amount missing or invalid |
   | 401 | missing or wrong `X-Service-Key` |
   | 403 | `Plan has expired` |
   | 404 | `No active billing for this user` |
   | 409 | `No tokens left`, or the `requestId` was used with a different amount or user |

Every cut is recorded in the `token_usages` collection (`requestId` unique,
requested amount and balance before/after).

### Admin: log of every cut attempt

Every consume call - success or failure - is also written to the
`token_attempts` collection, with its `result` (`SUCCESS`,
`ALREADY_PROCESSED`, `NO_TOKENS`, `EXPIRED`, `NO_SUBSCRIPTION`,
`REQUEST_ID_CONFLICT`, `INVALID_REQUEST`, `ERROR`), the HTTP status SOS got,
the message and the balance. Calls refused for a bad `X-Service-Key` and verify
calls are not logged. It is read at:

```
GET /admin/billings/tokens/attempts?userId=&requestId=&result=&from=&to=&page=1&limit=20
```

Every filter is optional; newest first; `limit` max 100. The answer is
`{ items: [...], page, limit, total }`.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
