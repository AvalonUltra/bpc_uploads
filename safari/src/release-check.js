
// --- This repository's builds: the "New release" notice -----------------------
// The popup and the options page say "New release v..." (and the toolbar badge
// gets a ^) when ext_upd_version_new in the extension's storage is newer than
// the installed version. Upstream sets it from its own releases. The builds of
// this repository set it from the newest release of the GitHub repository they
// come from, so the notice only appears once that repository has built and
// published the newer version, and its link (ext_url in options/version.js)
// leads there. check_update() calls bpcReleaseCheck(); upstream's
// setExtVersionNew() no longer sets anything (RELEASE_CHECK in
// safari/build.mjs). Appended to background.js by safari/build.mjs and
// chrome/build.mjs.
var bpcLatestRelease = '__LATEST_RELEASE_API__';
var bpcReleaseChecking = null;

function bpcReleaseNotice(version) {
  ext_version_new = version;
  ext_upd_version_new = version;
  ext_api.storage.local.set({
    ext_version_new: version,
    ext_upd_version_new: version,
    bpc_release_notice: true
  });
}

// The version in a release's tag, v<version>-<build> (for example
// v4.5.1.6-20261217.4.23, see the release job of .github/workflows/safari.yml).
function bpcReleaseVersion(release) {
  var match = /^v(\d+(?:\.\d+){0,3})-\d+(?:\.\d+){0,2}$/.exec((release && release.tag_name) || '');
  return match ? match[1] : '';
}

// Like upstream's check: when there is no answer, the notice is cleared.
function bpcReleaseCheck() {
  if (bpcReleaseChecking)
    return bpcReleaseChecking;
  bpcReleaseChecking = fetch(bpcLatestRelease)
  .then(function (response) {
    if (!response.ok)
      throw new Error('HTTP ' + response.status);
    return response.json();
  })
  .then(bpcReleaseVersion, function (err) {
    return '';
  })
  .then(function (version) {
    bpcReleaseChecking = null;
    bpcReleaseNotice(version);
  });
  return bpcReleaseChecking;
}

// What an earlier build stored came from upstream's check: it is replaced the
// first time this code runs, instead of staying until the next check.
ext_api.storage.local.get({optInUpdate: true, bpc_release_notice: false}, function (items) {
  if (!items.bpc_release_notice) {
    if (items.optInUpdate)
      bpcReleaseCheck();
    else
      bpcReleaseNotice('');
  }
});
