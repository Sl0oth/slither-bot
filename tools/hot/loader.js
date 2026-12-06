// Embedded in the generated Tampermonkey script by server.js. Keep the pairing
// values and GM APIs outside the game page. Only the bot source runs there.
function startHunter(initial, endpoint, proof) {
  'use strict';
  const page = unsafeWindow;
  let active, rejected, delay = 1500;
  function install(build) {
    // Compile before replacing the previous bot. Compile in the game realm so
    // the bot has the exact same access as the standalone @grant none script.
    const launch = page.Function(build.source);
    const previous = page.__slitherBot;
    launch();
    const next = page.__slitherBot;
    if (!next || next === previous || !next.state || !next.destroy) throw Error('No new bot');
    next.state.liveBuild = build.id;
    active = build;
  }

  function apply(build) {
    if (!build || !build.source || build.id === active?.id || build.id === rejected) return;
    const before = page.__slitherBot;
    try {
      install(build);
    } catch (error) {
      rejected = build.id;
      console.error('[hunter] update rejected', error);
      if (active && (before !== page.__slitherBot || !before?.running)) install(active);
      return;
    }
    try { GM_setValue('lastGood', build); } catch (error) { console.warn('[hunter] cache unavailable', error); }
  }

  // A tab can start or respawn while the development server is offline.
  const saved = GM_getValue('lastGood', null);
  apply(saved || initial);
  if (!active) apply(initial);
  function retry() {
    delay = Math.min(delay * 2, 15000);
    setTimeout(poll, delay);
  }
  function poll() {
    GM_xmlhttpRequest({
      method: 'GET', url: endpoint + '?current=' + encodeURIComponent(active?.id || ''),
      anonymous: true, redirect: 'error', timeout: 4000, nocache: true,
      onload(response) {
        try {
          if (response.status !== 200) return retry();
          const update = JSON.parse(response.responseText);
          if (update.proof !== proof) return retry();
          apply(update.build);
          delay = 1500;
          setTimeout(poll, delay);
        } catch (error) { retry(); }
      },
      ontimeout: retry, onerror: retry, onabort: retry,
    });
  }
  poll();
}
if (typeof module !== 'undefined') module.exports = startHunter;
