/**
 * Sponsor Sandbox — Overview page.
 *
 * Scoped to the authenticated account:
 *   0. Action banner — a booking in a creative-changeable status with no
 *      creative yet is the sponsor's #1 job; a pending_approval booking with
 *      a creative is calmly reported as under review.
 *   1. Download Library — the member's private, clearable Commons history.
 *   2. My Temples    — one card per temple the account owns placements on
 *                      (traffic + attention + top countries from the guarded
 *                      temple enrichment). Hidden entirely when there are none.
 *   3. My Placements — one row per booking (impressions, viewability, clicks,
 *                      CTR, 30d sparkline); a row opens the placement detail.
 *                      Hidden entirely when there are none.
 *   An account with nothing at all gets ONE elegant empty state instead of a
 *   wall of empty boxes. Patron plaques are managed in Patronage; sponsorship
 *   frames, requests, and creatives are managed in Sponsorship.
 * Legacy one-time setup links arrive at /account/?token=… and are forwarded
 * to the login page, which owns the set-password flow.
 */
(function () {
  'use strict';

  // Dual-exported for node tests (the js/ink.js pattern): window access is
  // guarded so requiring this file outside a browser never throws.
  var S = (typeof window !== 'undefined' && window.Sandbox) || null;
  var IMAGE_CHANGEABLE_STATUSES = ['pending_upload', 'rejected', 'approved', 'live', 'pending_approval'];

  function bookingHasCreative(b) {
    return Boolean(b.hasCreative || b.creativePath);
  }

  /**
   * The banner decision table as a pure function (dual-exported below so the
   * node suite drives the exact logic the UI runs). Exactly one of four
   * states per booking:
   *   'upload'  — a creative is genuinely missing            → gold action banner
   *   'review'  — a creative is staged in the review queue   → calm "under review" note
   *   'publish' — approved with a creative but not live yet  → publish call-to-action
   *   'none'    — live and quiet, or a status the banner ignores
   * A pending image change request always wins: the reviewer must see the
   * latest upload before the sponsor is asked to publish anything.
   */
  function decideBannerState(b) {
    var hasCreative = bookingHasCreative(b);
    if (b.pendingImageRequest) return 'review';
    if (IMAGE_CHANGEABLE_STATUSES.indexOf(b.status) !== -1 && !hasCreative) return 'upload';
    if (b.status === 'pending_approval' && hasCreative) return 'review';
    if (b.status === 'approved' && hasCreative) return 'publish';
    return 'none';
  }

  function slotList(bookings) {
    return bookings
      .map(function (b) {
        return '<strong>' + S.esc(b.slotName) + '</strong>';
      })
      .join(', ');
  }

  /**
   * The top-of-page action area. Four honest states per booking, decided by
   * decideBannerState above from the enriched /me payload (hasCreative,
   * pendingImageRequest). Multiple banners can stack (one per state) when
   * different placements sit in different states.
   */
  function renderActions(bookings) {
    var wrap = document.getElementById('overview-actions');
    var awaiting = bookings.filter(function (b) {
      return decideBannerState(b) === 'upload';
    });
    var inReview = bookings.filter(function (b) {
      return decideBannerState(b) === 'review';
    });
    var publishable = bookings.filter(function (b) {
      return decideBannerState(b) === 'publish';
    });
    var html = '';
    if (awaiting.length) {
      html +=
        '<div class="sb-action-banner" role="alert">' +
        '<span class="sb-action-glyph" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M12 16V4"></path><path d="m6 10 6-6 6 6"></path><path d="M4 20h16"></path>' +
        '</svg></span>' +
        '<div class="sb-action-body">' +
        '<h2>Action needed — upload your creative</h2>' +
        '<p>' + slotList(awaiting) + (awaiting.length === 1 ? ' has' : ' have') +
        ' no creative yet — the placement can’t go live until you upload one.</p>' +
        '</div>' +
        '<a class="sb-btn sb-btn-primary" href="/account/sponsorship/?view=creatives">Upload creative</a>' +
        '</div>';
    }
    if (publishable.length) {
      html +=
        '<div class="sb-action-banner" role="alert">' +
        '<span class="sb-action-glyph" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
        '<polygon points="6 3 20 12 6 21 6 3"></polygon>' +
        '</svg></span>' +
        '<div class="sb-action-body">' +
        '<h2>Approved — publish when you’re ready</h2>' +
        '<p>' + slotList(publishable) + (publishable.length === 1 ? ' has' : ' have') +
        ' an approved creative. Nothing appears on the temple until you publish.</p>' +
        '</div>' +
        '<button type="button" class="sb-btn sb-btn-primary" id="sb-publish-all">Publish now</button>' +
        '</div>';
    }
    if (inReview.length) {
      html +=
        '<div class="sb-action-banner info" role="status">' +
        '<span class="sb-action-glyph" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
        '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>' +
        '</svg></span>' +
        '<div class="sb-action-body">' +
        '<h2>Creative under review by the PuniCodex team</h2>' +
        '<p>' + slotList(inReview) + ' — we’ll email you the moment it’s approved. No action needed from you.</p>' +
        '</div>' +
        '</div>';
    }
    wrap.innerHTML = html;

    var publishBtn = document.getElementById('sb-publish-all');
    if (publishBtn) {
      publishBtn.addEventListener('click', async function () {
        publishBtn.disabled = true;
        publishBtn.textContent = 'Publishing…';
        try {
          for (var i = 0; i < publishable.length; i++) {
            await S.api('/api/account/bookings/' + publishable[i].id + '/publish/', { method: 'POST', body: {} });
          }
          window.location.reload();
        } catch (err) {
          publishBtn.disabled = false;
          publishBtn.textContent = 'Publish now';
          alert(err.message || 'Could not publish — please try again.');
        }
      });
    }
  }

  function sumLastDays(byDay, key, days) {
    var series = (byDay || []).slice(-days);
    return series.reduce(function (sum, d) {
      return sum + (Number(d[key]) || 0);
    }, 0);
  }

  function renderTempleCard(templeId, placements, data) {
    var views7 = sumLastDays(data.byDay, 'human', 7);
    var attention = data.attention ? S.fmtMs(data.attention.avgVisibleMs) : '—';
    var countries = (data.countries || []).slice(0, 3);
    return (
      '<div class="sb-panel sb-temple-card">' +
      '<img class="sb-temple-mascot" src="/sites/' + S.esc(templeId) + '/assets/' + S.esc(templeId) + '_mascot.webp" alt="" loading="lazy" onerror="this.style.display=\'none\'">' +
      '<div class="sb-temple-body">' +
      '<h3 class="sb-temple-name">' + S.esc(templeId) + '</h3>' +
      '<p class="sb-temple-meta">' + placements + ' placement' + (placements === 1 ? '' : 's') +
      ' · <a href="/sites/' + S.esc(templeId) + '/">view temple &rarr;</a></p>' +
      '<div class="sb-metric-row">' +
      '<div><div class="sb-metric-value">' + S.esc(S.fmtNumber(views7)) + '</div><div class="sb-metric-label">Page views · 7d</div></div>' +
      '<div><div class="sb-metric-value">' + S.esc(attention) + '</div><div class="sb-metric-label">Avg. attention</div></div>' +
      '</div>' +
      (countries.length
        ? '<div class="sb-chip-row">' +
          countries
            .map(function (c) {
              return '<span class="sb-chip">' + S.esc(S.countryName(c.country)) + ' · ' + S.esc(S.fmtNumber(c.views)) + '</span>';
            })
            .join('') +
          '</div>'
        : '') +
      '</div></div>'
    );
  }

  function renderPlacements(slots) {
    var wrap = document.getElementById('placements-list');
    if (!slots.length) {
      // No rows → the whole section disappears (never an empty box).
      document.getElementById('placements-section').hidden = true;
      return;
    }
    var rows = slots
      .map(function (s) {
        return (
          '<tr class="clickable" data-booking-id="' + S.esc(s.bookingId) + '" tabindex="0" role="link" aria-label="Open placement detail for ' + S.esc(s.slotName) + '">' +
          '<td>' + S.esc(s.slotName) + '<span class="sb-cell-sub">' + S.esc(s.slotSlug || '') + (s.isBundle ? ' · takeover' : '') + '</span></td>' +
          '<td>' + S.esc(s.siteSlug) + '</td>' +
          '<td>' + S.statusBadge(s.status) + '</td>' +
          '<td class="num">' + S.esc(S.fmtNumber(s.impressions)) + '</td>' +
          '<td class="num">' + S.esc(s.viewabilityPct || '0.0') + '%</td>' +
          '<td class="num">' + S.esc(S.fmtNumber(s.clicks)) + '</td>' +
          '<td class="num">' + S.esc(s.ctr) + '%</td>' +
          '<td>' + S.sparkline(s.daily, 'impressions') + '</td>' +
          '</tr>'
        );
      })
      .join('');
    wrap.innerHTML =
      '<div class="sb-table-wrap"><table class="sb-table">' +
      '<thead><tr><th>Placement</th><th>Temple</th><th>Status</th><th class="num">Impr.</th><th class="num">Viewable</th><th class="num">Clicks</th><th class="num">CTR</th><th>30d</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';

    Array.prototype.forEach.call(wrap.querySelectorAll('tr.clickable'), function (row) {
      var open = function () {
        window.location.href = '/account/slot/?id=' + encodeURIComponent(row.getAttribute('data-booking-id'));
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });
  }

  function renderIdentity(me) {
    var roles = [];
    if (me.account.isSponsor) roles.push('Sponsor');
    if (me.account.isPatron) roles.push('Patron');
    var scholars = (me.identity && me.identity.scholars) || [];
    scholars.forEach(function (profile) {
      roles.push(profile.role.replace(/_/g, ' ') + ' · ' + (profile.institutionName || 'Scholar'));
    });
    if (!roles.length) roles.push('PuniCodex member');
    document.getElementById('overview-roles').innerHTML = roles
      .map(function (role) { return '<span class="sb-identity-role">' + S.esc(role) + '</span>'; })
      .join('');

    var orders = (me.resources && me.resources.orders) || [];
    document.getElementById('orders-meta').textContent = orders.length
      ? orders.length + ' order' + (orders.length === 1 ? '' : 's') + ' · view orders & tracking →'
      : 'Your orders and tracking will appear here →';
    document.getElementById('scholar-module').hidden = scholars.length === 0;
    document.getElementById('institution-module').hidden =
      !me.capabilities || me.capabilities.indexOf('institution.manage') === -1;
    document.getElementById('education-module').hidden = scholars.length === 0;

    var initiation = (me.identity && me.identity.initiation) || { currentChapter: 0, totalChapters: 1 };
    var total = Math.max(1, Number(initiation.totalChapters) || 1);
    var current = Math.max(0, Number(initiation.currentChapter) || 0);
    var complete = Boolean(initiation.completedAt);
    var percent = complete ? 100 : Math.min(100, Math.round((current / total) * 100));
    document.getElementById('initiation-status').textContent = complete
      ? 'Initiation complete'
      : current > 0
        ? 'Continue your ascent'
        : 'Your initiation awaits';
    document.getElementById('initiation-count').textContent = current + ' / ' + total + ' scenes';
    document.getElementById('initiation-link').textContent = complete
      ? 'Return to the First Principles'
      : current > 0
        ? 'Continue the First Principles'
        : 'Enter the First Principles';
    var bar = document.getElementById('initiation-bar');
    bar.setAttribute('aria-valuenow', String(percent));
    bar.firstElementChild.style.width = percent + '%';
  }

  function renderDownloads(items) {
    var wrap = document.getElementById('download-list');
    var clear = document.getElementById('download-clear');
    clear.hidden = items.length === 0;
    document.getElementById('downloads-meta').textContent = items.length
      ? items.length + ' work' + (items.length === 1 ? '' : 's') + ' in your private library →'
      : 'Your download history will appear here →';
    if (!items.length) {
      wrap.className = '';
      wrap.innerHTML =
        '<div class="sb-state">No Commons downloads yet. <a href="/store/art/?view=commons">Explore the Commons</a>—anything you download while signed in will be kept here.</div>';
      return;
    }
    wrap.className = 'sb-download-grid';
    wrap.innerHTML = items
      .map(function (item) {
        return (
          '<article class="sb-download-card">' +
          '<a class="sb-download-media" href="' + S.esc(item.detailUrl) + '">' +
          '<img src="' + S.esc(item.assetUrl) + '" alt="' + S.esc(item.title) + '" loading="lazy">' +
          '</a><div class="sb-download-body">' +
          '<span class="sb-module-kicker">' + S.esc(item.templeId) + ' · ' + S.esc(item.license) + '</span>' +
          '<h3>' + S.esc(item.title) + '</h3>' +
          '<p>' + S.esc(S.fmtNumber(item.downloadCount)) + (item.downloadCount === 1 ? ' download' : ' downloads') +
          ' · last ' + S.esc(S.fmtDate(item.lastDownloadedAt)) + '</p>' +
          '<div class="sb-download-actions">' +
          '<a class="sb-btn sb-btn-ghost sb-btn-sm" href="' + S.esc(item.detailUrl) + '">Details</a>' +
          '<a class="sb-btn sb-btn-primary sb-btn-sm sb-download-again" data-asset-id="' + S.esc(item.id) + '" href="' + S.esc(item.assetUrl) + '" download>Download again</a>' +
          '</div></div></article>'
        );
      })
      .join('');
    Array.prototype.forEach.call(wrap.querySelectorAll('.sb-download-again'), function (link) {
      link.addEventListener('click', function () {
        S.api('/api/account/downloads/', {
          method: 'POST',
          body: { assetId: link.getAttribute('data-asset-id') },
        })
          .then(function () { return loadDownloads(); })
          .catch(function () {});
      });
    });
  }

  async function loadDownloads() {
    try {
      var data = await S.api('/api/account/downloads/');
      renderDownloads(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      document.getElementById('download-clear').hidden = true;
      document.getElementById('downloads-meta').textContent = 'Download history unavailable';
      var wrap = document.getElementById('download-list');
      wrap.className = '';
      wrap.innerHTML = '<div class="sb-state error">' + S.esc(err.message) + '</div>';
    }
  }

  async function init() {
    // Forward one-time setup/reset links to the login page, which owns that
    // flow (activation emails point at /account/?token=…).
    var params = new URLSearchParams(window.location.search);
    if (params.get('token')) {
      window.location.replace('/account/login/?token=' + encodeURIComponent(params.get('token')));
      return;
    }

    var me = await S.requireAccount();
    if (!me) return; // redirected to login

    S.mountShell('overview', me.account.email, me);
    renderIdentity(me);
    var kinds = [];
    if (me.account.isSponsor) kinds.push('Sponsor');
    if (me.account.isPatron) kinds.push('Patron');
    document.getElementById('overview-sub').textContent =
      me.account.email + (kinds.length ? ' · ' + kinds.join(' & ') : '');

    // The sponsor's next move comes first: missing creatives, then review state.
    renderActions(me.resources.bookings || []);
    loadDownloads();

    var clearDownloads = document.getElementById('download-clear');
    clearDownloads.addEventListener('click', async function () {
      if (!window.confirm('Clear your entire download history? The artwork will remain available in the Commons.')) return;
      clearDownloads.disabled = true;
      try {
        await S.api('/api/account/downloads/', { method: 'DELETE' });
        await loadDownloads();
      } catch (err) {
        alert(err.message || 'Could not clear your download history.');
      } finally {
        clearDownloads.disabled = false;
      }
    });

    // Temple cards: per owned temple, with per-card failure isolation.
    var templeIds = [];
    var placementCounts = {};
    (me.resources.bookings || []).forEach(function (b) {
      if (!b.siteSlug) return;
      placementCounts[b.siteSlug] = (placementCounts[b.siteSlug] || 0) + 1;
      if (templeIds.indexOf(b.siteSlug) === -1) templeIds.push(b.siteSlug);
    });
    (me.resources.patrons || []).forEach(function (p) {
      if (p.templeId && templeIds.indexOf(p.templeId) === -1) templeIds.push(p.templeId);
    });

    var templeWrap = document.getElementById('temple-cards');
    if (!templeIds.length) {
      // No rows → the whole section disappears (never an empty box).
      document.getElementById('temples-section').hidden = true;
    } else {
      var cards = await Promise.all(
        templeIds.map(async function (id) {
          try {
            var data = await S.api('/api/account/analytics/temple/' + encodeURIComponent(id) + '/');
            return renderTempleCard(id, placementCounts[id] || 0, data);
          } catch (err) {
            return (
              '<div class="sb-panel sb-temple-card"><div class="sb-temple-body">' +
              '<h3 class="sb-temple-name">' + S.esc(id) + '</h3>' +
              '<p class="sb-temple-meta">Traffic unavailable: ' + S.esc(err.message) + '</p>' +
              '</div></div>'
            );
          }
        })
      );
      templeWrap.innerHTML = cards.join('');
    }

    // Only sponsors have placement analytics. Members and patrons never need
    // to enter the sponsor-only endpoint.
    if (!(me.resources.bookings || []).length) {
      document.getElementById('placements-section').hidden = true;
    } else {
      try {
        var space = await S.api('/api/account/analytics/space/');
        renderPlacements(space.slots || []);
      } catch (err) {
        document.getElementById('placements-list').innerHTML =
          '<div class="sb-state error">' + S.esc(err.message) + '</div>';
      }
    }

    // Nothing at all → one elegant empty state instead of empty sections.
    var hasNothing = !(me.resources.bookings || []).length && !(me.resources.patrons || []).length;
    if (hasNothing) {
      var emptyWrap = document.getElementById('overview-empty');
      emptyWrap.innerHTML = S.emptyHero();
      emptyWrap.hidden = false;
    }
  }

  if (typeof document !== 'undefined') {
    init().catch(function (err) {
      document.getElementById('temple-cards').innerHTML =
        '<div class="sb-state error">' + S.esc(err.message) + '</div>';
    });
  }

  // Dual export for the node banner-decision suite (js/ink.js pattern).
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { decideBannerState: decideBannerState };
  }
})();
