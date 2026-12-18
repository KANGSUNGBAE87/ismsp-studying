const STORAGE_PREFIX = "ismsp-study:";

export function createBrowserPlatform() {
  return {
    storage: {
      get(key, fallback = null) {
        try {
          const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${key}`);
          return raw === null ? fallback : JSON.parse(raw);
        } catch {
          return fallback;
        }
      },
      set(key, value) {
        try {
          window.localStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(value));
        } catch {
          // Local storage may be unavailable in private or embedded contexts.
        }
      },
    },
    haptics: {
      impact() {
        if ("vibrate" in navigator) navigator.vibrate(10);
      },
    },
    locale: {
      defaultLocale() {
        return "ko";
      },
    },
  };
}

// Ads adapter. Keeps Apps in Toss / Google Play SDK calls out of product logic.
// Real ads use @apps-in-toss/web-framework:
//   showFullScreenAd({ options:{adGroupId}, onEvent, onError })  // interstitial + rewarded
//   TossAds.initialize() + TossAds.attachBanner(adGroupId, target, opts)  // banner
// Reward semantics follow the global rewarded-ad rule:
// - reward is granted ONLY on the `userEarnedReward` event (never close/dismiss),
// - `dismissed` waits a short grace window (userEarnedReward can arrive late),
// - the caller persists the unlock by id so reopening does not re-lock it.
// Ad errors never block product features: when the SDK reports an error
// (no inventory, restricted placement, unsupported app version, ...), callers get
// { rewarded:false, error:true } and should continue without the ad.
// - 1005: the placement is restricted (e.g. Apps in Toss organic-visitor policy
//   from 2026-12-26). Remember it and do not re-request it in this session.
// - failedToShow: treated as an error for this attempt (no rapid retry).
const REWARD_GRACE_MS = 500;
const AD_ERROR_RESTRICTED = "1005";
const BANNER_INIT_WAIT_MS = 3000;

// Loaded only when bundled by `ait build`. In the plain static/web preview the
// bare specifier fails to resolve, so we fall back to a confirm()-based stub.
let aitModulePromise;
function loadAitModule(override) {
  if (override !== undefined) return Promise.resolve(override);
  if (!aitModulePromise) {
    aitModulePromise = import("@apps-in-toss/web-framework").catch(() => null);
  }
  return aitModulePromise;
}

export function createAdsAdapter(options = {}) {
  const getModule = () => loadAitModule(options.module);

  const restrictedPlacements = new Set();
  let bannerInitPromise;

  function errorCode(error) {
    const code = error?.code ?? error?.error?.code;
    return code === undefined || code === null ? undefined : String(code);
  }

  function isSupported(fn) {
    if (typeof fn?.isSupported !== "function") return true;
    try {
      return fn.isSupported() !== false;
    } catch {
      return false;
    }
  }

  async function showFullScreen(placementId, { rewarded }) {
    const sdk = await getModule();
    if (sdk && typeof sdk.showFullScreenAd === "function") {
      if (restrictedPlacements.has(placementId)) {
        return { rewarded: false, error: true, code: AD_ERROR_RESTRICTED };
      }
      if (!isSupported(sdk.showFullScreenAd)) {
        return { rewarded: false, error: true, unsupported: true };
      }
      return new Promise((resolve) => {
        let earned = false;
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        try {
          sdk.showFullScreenAd({
            options: { adGroupId: placementId },
            onEvent: (event) => {
              if (event?.type === "userEarnedReward") {
                earned = true; // reward confirmed here and ONLY here
              } else if (event?.type === "dismissed" || event?.type === "closed") {
                // grace window: userEarnedReward may still be in flight
                setTimeout(() => finish({ rewarded: rewarded ? earned : false, dismissed: true }), REWARD_GRACE_MS);
              } else if (event?.type === "failedToShow") {
                finish({ rewarded: false, error: true, code: "failedToShow" });
              }
            },
            onError: (error) => {
              const code = errorCode(error);
              if (code === AD_ERROR_RESTRICTED) restrictedPlacements.add(placementId);
              finish({ rewarded: false, error: true, code });
            },
          });
        } catch {
          finish({ rewarded: false, error: true });
        }
      });
    }

    // Web / static-preview stub: simulate a watch so the flow is testable.
    const canConfirm = typeof window !== "undefined" && typeof window.confirm === "function";
    const watched = rewarded
      ? (canConfirm ? window.confirm(options.stubRewardPrompt ?? "[광고 시뮬레이션] 리워드 광고를 끝까지 시청하시겠습니까?\n확인 = 시청 완료(보상 지급), 취소 = 미시청") : true)
      : true;
    return { rewarded: rewarded ? Boolean(watched) : false, dismissed: true, stub: true };
  }

  return {
    async isAvailable() {
      return Boolean(await getModule());
    },
    bannerSupported() {
      return true;
    },
    async showRewarded(placementId) {
      return showFullScreen(placementId, { rewarded: true });
    },
    async showInterstitial(placementId) {
      await showFullScreen(placementId, { rewarded: false });
    },
    // Real Apps in Toss banner via TossAds.
    // Returns "attached", "unavailable" (SDK present but the banner can't show:
    // unsupported, init failed, restricted placement or attach error) or "stub"
    // (plain web preview, so the app shell can render its own placeholder).
    // onUnavailable fires if the banner later reports no fill / render failure,
    // so the caller can hide the empty slot. Restricted (1005) is never retried.
    async mountBanner(placementId, target, { onUnavailable } = {}) {
      const sdk = await getModule();
      const tossAds = sdk?.TossAds;
      if (!tossAds || typeof tossAds.attachBanner !== "function") return "stub";
      if (restrictedPlacements.has(placementId)) return "unavailable";
      if (!isSupported(tossAds.initialize) || !isSupported(tossAds.attachBanner)) return "unavailable";
      const markUnavailable = (payload) => {
        if (errorCode(payload) === AD_ERROR_RESTRICTED) restrictedPlacements.add(placementId);
        if (typeof onUnavailable === "function") onUnavailable(errorCode(payload));
      };
      try {
        if (!bannerInitPromise) {
          bannerInitPromise = new Promise((resolve) => {
            try {
              const maybe = tossAds.initialize({
                callbacks: {
                  onInitialized: () => resolve(true),
                  onInitializationFailed: () => resolve(false),
                },
              });
              // Some SDK versions return a promise; others only use the callbacks.
              // If neither answers, assume ready after a short wait (render
              // failures still reach onAdFailedToRender and hide the slot).
              if (maybe && typeof maybe.then === "function") {
                maybe.then(() => resolve(true), () => resolve(false));
              }
              setTimeout(() => resolve(true), BANNER_INIT_WAIT_MS);
            } catch {
              resolve(false);
            }
          });
        }
        if (!(await bannerInitPromise)) {
          bannerInitPromise = undefined; // allow one fresh attempt on next mount
          return "unavailable";
        }
        tossAds.attachBanner(placementId, target, {
          theme: "auto",
          tone: "blackAndWhite",
          variant: "expanded",
          callbacks: {
            onNoFill: () => markUnavailable(),
            onAdFailedToRender: (payload) => markUnavailable(payload),
          },
        });
        return "attached";
      } catch {
        return "unavailable";
      }
    },
  };
}
