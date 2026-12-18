# 2026-12-18 Ad Error Fallback (Apps in Toss organic-visitor ad policy)

Actor: claude

## User Request

- Prepare for the Apps in Toss in-app ad policy that starts 2026-12-26: mini-apps
  under 500 cumulative organic visitors lose their ad placements, and ad requests
  then fail with error 1005. Open a draft PR with the fix; no review submission.

## Problem

- Three rewarded-ad gates (wrong-note bundle, wrong list, extra session) treated
  any non-reward as "not watched" and returned. If the placement is restricted or
  the ad fails to load, those features became unusable.
- Banner: `TossAds.initialize()` was not awaited, no failure callbacks were set,
  and a failed mount showed the "Sponsored" placeholder instead of hiding.

## Decisions

- Ad errors never block features: the gates continue when `result.error` is set;
  only a user who closes the ad before the reward is asked to retry.
- Adapter remembers 1005 per placement and does not re-request it in the session.
  `failedToShow` and `isSupported() === false` are errors (no rapid retry).
- `mountBanner` returns "attached" | "unavailable" | "stub"; the placeholder only
  renders in the web stub. `onNoFill` / `onAdFailedToRender` hide the slot and
  drop the reserved bottom padding (`body.no-ad-banner`).

## Files Changed

- `src/platform/adapters.js`, `public/app.js`, `public/styles.css`
- `tests/adsAdapter.test.mjs` (new, fake SDK injected via `options.module`)

## Verification

- `npm test`: all pass. Not tested on a device or in the Apps in Toss sandbox.

## Risks / Next Steps

- Check on a real device that the SDK's error payload carries `code` as assumed
  (`error.code`, or `payload.error.code` for banners).
- Error codes need WebView SDK 3.x; the project is on `@apps-in-toss/web-framework`
  ^2.9.2, so 1005 may surface as a generic error. The fallback still lets users
  through either way. SDK 2.x apps can't be updated after 2027-02-26.
- Product decision left to the owner: Apps in Toss ad policy prohibits making a
  feature depend on watching an ad to the end; these gates still do.
- Knowledge-store promotion and graph refresh not run (cloud session, no access
  to the local knowledge store).
