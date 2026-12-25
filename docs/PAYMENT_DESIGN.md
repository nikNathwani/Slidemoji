# Payment design: from Unlock to premium

Status: **live** since December 25, 2026. Tested in Stripe's test mode, then with one real purchase.

## The rules

1. The server decides who is buying. It never takes the browser's word for it.
2. Someone who already has premium can't start a checkout.
3. Each user has at most one checkout that can still be paid.
4. Premium is granted only when Stripe says the money has arrived.
5. A step that fails halfway can always be retried safely.

## What was wrong before

| Problem                                                                                                    | How I know                                                                            |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Checkout trusts the `uid` the browser sends                                                                | Read in `api/create-checkout-session.js`                                              |
| Checkout doesn't look at premium status, so a user can pay twice                                           | Read in the same file                                                                 |
| `returnUrl` accepts any `https` site, so it doesn't prevent an open redirect                               | Tested: `https://evil.example` was accepted                                           |
| Checkout can't run locally, because `http://localhost` is rejected                                         | Tested: returns 400                                                                   |
| The webhook doesn't check `payment_status`                                                                 | Read in `api/stripe-webhook.js`                                                       |
| On preview deployments, two endpoints can grant premium in the **real** database without proof of purchase | Test-mode code paths, plus Firebase settings shared by Preview and Production (below) |

About the last row: `dev-grant-premium` works whenever the Stripe key is a test key, and the webhook skips its signature check in the same case. Previews use a test key with the production database. Vercel's login wall blocks outsiders today (tested: 401), but it is the only thing that does. Production itself is safe: `dev-grant-premium` returns 403 there, and the webhook checks signatures.

## The design

### Starting a checkout

The browser sends one thing: its Firebase ID token, in the `Authorization` header. No `uid`, no `returnUrl`, no key.

The server then:

1. **Verifies the token** and takes the `uid` from it. Guests are refused and asked to sign in with Google. The app already hides the paywall from guests, and a purchase on a guest account could be lost.
2. **Reads the user's record.** Already premium: refuse. No record: refuse, because the webhook would have nothing to update.
3. **Finds or creates the user's checkout record** in a Firestore transaction.
4. **Asks Stripe for that checkout's real status** and acts on it:

| Stripe says            | Server does                                                    |
| ---------------------- | -------------------------------------------------------------- |
| Open                   | Returns the same payment page                                  |
| Complete               | Refuses: "We have your payment. Your archive is unlocking."    |
| Expired, or not found  | Starts a new checkout record, then a new session               |
| No session created yet | Creates one, using the record's `attemptId` as idempotency key |

"Not found" covers a test-mode session, since test and live share one database.

### The checkout record

`checkouts/{uid}` holds `{ attemptId, sessionId, createdAt }`. Only the server can touch it; the existing Firestore rules already deny every collection they don't name, so the rules don't change.

The `attemptId` is saved **before** calling Stripe. That one choice covers every case:

- **Lost reply, page reload, second tab, second device:** all find the same record, so all get the same session.
- **Two requests at the same moment:** the transaction gives both the same `attemptId`, and Stripe returns one session for one key.
- **Cancelled:** cancelling only leaves Stripe's page. The session stays open, so clicking Unlock again returns to it.
- **Stripe unreachable, or still working (409):** keep the record, so the next click retries with the same key.
- **Any other Stripe error:** clear the `attemptId`, because Stripe replays a saved error for a reused key.

Stripe forgets a key after at least 24 hours. That's safe here: sessions last 24 hours, so by then the old one can't be paid.

### Where Stripe sends people back

The server sets this itself: the live site in production, the deployment's own address on previews, and `localhost` in local development. This removes the open redirect and makes local checkout work.

### Granting premium (webhook)

Keep the signature check, and keep recording the event and granting premium in one write. Change three things:

- **Grant only if `payment_status` is `paid`.** Also handle `checkout.session.async_payment_succeeded`, which Stripe sends when a slow payment arrives later. The Stripe webhook settings need that event added.
- **Skip the signature check only in local development**, never on a deployed site. The code checks `NODE_ENV`, because `vercel dev` doesn't set `VERCEL_ENV`.
- **Notice a second payment.** If the user is already premium, record the event with `duplicatePayment: true` and log an error, so it can be refunded by hand. Rule 3 should make this nearly impossible.

### Refunds (webhook)

Refund in Stripe as usual. Stripe then sends `charge.refunded`, and the webhook removes premium and forgets the finished checkout in one write, so the user can buy again. The Stripe webhook settings need that event added.

- **Only full refunds count.** A partial refund changes nothing.
- **Another payment keeps premium.** If someone paid twice, refunding either payment leaves premium on.
- **Order doesn't matter.** If the refund message arrives first, the late payment message doesn't grant premium.
- **Not covered:** a refund that later fails at the bank, or a payment disputed with the bank. Use `scripts/grant-premium.js` for those.

### Removed

`api/dev-grant-premium.js`. Nothing in the app calls it, and `scripts/grant-premium.js` does the same job. That script's `--revoke` option should also delete the user's checkout record, so a refunded user can buy again.

## Decisions

| Question                                              | Decision                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Should a refund remove premium automatically?         | Yes, for full refunds. (Changed December 25, 2026; it was a manual step at first.)                                              |
| Should a double payment be refunded automatically?    | No. Record it and refund by hand; it should almost never happen.                                                                |
| Should the archive paywall be enforced on the server? | No. Any signed-in player can technically read past puzzles. Moving 200+ puzzles behind a server check isn't worth it at $3.     |
| Should development get its own database?              | Not now. Closing the two preview paths removes the main danger. Test purchases on previews would still mark real users premium. |

## Tests

Automated, one or more per rule:

- Missing, invalid and guest tokens are refused; a `uid` in the body is ignored.
- A premium user, and a user with no record, are refused.
- Lost reply, reload, second tab and simultaneous clicks all lead to one session.
- Open, complete, expired and not-found sessions each behave as in the table.
- A saved Stripe error doesn't trap the user.
- Return addresses are correct in production, preview and local development.
- The webhook ignores unpaid sessions, grants on the later "paid" event, flags a second payment, and checks signatures on previews.
- The existing webhook tests keep passing.

Then the Firestore emulator for the simultaneous case, since a fake database can't prove a transaction works. Last, one complete test-mode purchase from Unlock to an open archive.

## Checking the token without firebase-admin/auth

`firebase-admin/auth` crashes on Vercel: it loads `jwks-rsa`, which fails with `ERR_REQUIRE_ESM`. It works locally, so only the preview deployment showed it. `server/verifyIdToken.js` does the same check with `jose`: Google's signature, this project, not expired.

## Old code versus new

Each problem replayed on both versions, using the Firestore and sign-in emulators and Stripe's sandbox:

| Case                                | Before               | Now                |
| ----------------------------------- | -------------------- | ------------------ |
| Reply lost, click again             | 2 payable pages      | 1                  |
| Three clicks or tabs at once        | 3 payable pages      | 1                  |
| Already premium                     | Given a payment page | Refused            |
| Browser claims someone else's `uid` | Accepted             | Ignored            |
| Not signed in                       | Given a payment page | Refused            |
| Return address on another site      | Accepted             | Ignored            |
| Checkout finished but not paid      | Premium granted      | No premium         |
| Forged payment message on a preview | Premium granted      | Refused            |
| A second payment arrives anyway     | Not noticed          | Flagged for refund |

In the browser: paid in one tab, then tried to pay again in a second tab that was already open. Stripe recorded one charge.

## Rollout

Risk: **moderate**. It changes live checkout, but not game code, existing premium users or the Firestore rules.

1. Build on a branch and run all the tests above. Done.
2. Add the extra event in Stripe's webhook settings. Done.
3. Merge, which deploys. Check the live site. Done, with one real purchase.
4. To undo: revert the merge. Leftover `checkouts` records are harmless.

Someone with the game already open during the deploy will get an error on Unlock until they reload.

## In plain language

> When you click Unlock, the browser sends proof of who's signed in, and my server checks it. It doesn't trust an ID from the browser. The server refuses if you've already paid. Otherwise it looks up your one saved checkout attempt and either returns you to it or starts a new one. I save the attempt's ID before I call Stripe and use it as Stripe's idempotency key. So if a reply gets lost, or you click in two tabs, everything leads to the same payment page, and that page can only be paid once.
>
> Coming back from Stripe doesn't unlock anything. Stripe separately sends my server a signed message. I check the signature and that the money arrived, then grant premium and record the message in one all-or-nothing write. If that fails, Stripe sends it again, and nothing is granted twice.
>
> I kept it proportionate: for a $3 purchase, I issue refunds by hand in Stripe and the archive lock is only in the app. Those were choices, not oversights.
