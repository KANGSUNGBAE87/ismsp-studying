import test from "node:test";
import assert from "node:assert/strict";
import { createAdsAdapter } from "../src/platform/adapters.js";

function fakeSdk({ onShow, bannerCallbacks, initFails = false, supported = true } = {}) {
  const calls = { show: 0, attach: 0 };
  const showFullScreenAd = (args) => {
    calls.show += 1;
    onShow?.(args);
  };
  showFullScreenAd.isSupported = () => supported;
  const sdk = {
    calls,
    showFullScreenAd,
    TossAds: {
      initialize({ callbacks } = {}) {
        setTimeout(() => (initFails ? callbacks?.onInitializationFailed?.() : callbacks?.onInitialized?.()), 0);
      },
      attachBanner(_id, _target, opts) {
        calls.attach += 1;
        bannerCallbacks?.(opts.callbacks);
      },
    },
  };
  return sdk;
}

test("rewarded: reward only on userEarnedReward", async () => {
  const sdk = fakeSdk({
    onShow: ({ onEvent }) => {
      onEvent({ type: "userEarnedReward" });
      onEvent({ type: "dismissed" });
    },
  });
  const ads = createAdsAdapter({ module: sdk });
  const result = await ads.showRewarded("p");
  assert.equal(result.rewarded, true);
  assert.equal(result.error, undefined);
});

test("rewarded: dismissed without reward is not an error", async () => {
  const sdk = fakeSdk({ onShow: ({ onEvent }) => onEvent({ type: "dismissed" }) });
  const result = await createAdsAdapter({ module: sdk }).showRewarded("p");
  assert.equal(result.rewarded, false);
  assert.equal(result.error, undefined);
});

test("rewarded: 1005 returns error and is not re-requested", async () => {
  const sdk = fakeSdk({ onShow: ({ onError }) => onError({ code: 1005 }) });
  const ads = createAdsAdapter({ module: sdk });
  const first = await ads.showRewarded("p");
  assert.deepEqual([first.error, first.code], [true, "1005"]);
  const second = await ads.showRewarded("p");
  assert.equal(second.error, true);
  assert.equal(sdk.calls.show, 1);
});

test("rewarded: failedToShow and unsupported are errors", async () => {
  const failed = await createAdsAdapter({
    module: fakeSdk({ onShow: ({ onEvent }) => onEvent({ type: "failedToShow" }) }),
  }).showRewarded("p");
  assert.equal(failed.error, true);
  const sdk = fakeSdk({ supported: false });
  const unsupported = await createAdsAdapter({ module: sdk }).showRewarded("p");
  assert.equal(unsupported.error, true);
  assert.equal(sdk.calls.show, 0);
});

test("banner: stub, attached, init failure and restricted", async () => {
  assert.equal(await createAdsAdapter({ module: null }).mountBanner("b", {}), "stub");
  assert.equal(await createAdsAdapter({ module: fakeSdk() }).mountBanner("b", {}), "attached");
  assert.equal(await createAdsAdapter({ module: fakeSdk({ initFails: true }) }).mountBanner("b", {}), "unavailable");

  let unavailableCode;
  const sdk = fakeSdk({ bannerCallbacks: (cb) => cb.onAdFailedToRender({ error: { code: 1005 } }) });
  const ads = createAdsAdapter({ module: sdk });
  assert.equal(await ads.mountBanner("b", {}, { onUnavailable: (c) => (unavailableCode = c) }), "attached");
  assert.equal(unavailableCode, "1005");
  assert.equal(await ads.mountBanner("b", {}), "unavailable");
  assert.equal(sdk.calls.attach, 1);
});
