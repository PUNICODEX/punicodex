(function () {
  'use strict';
  var S = window.Sandbox;
  var state = { me: null, matches: [], selected: new Map(), requests: [], busy: false };

  function el(id) { return document.getElementById(id); }
  function message(text, kind) {
    var node = el('sa-message');
    node.textContent = text;
    node.className = 'sa-message' + (kind ? ' ' + kind : '');
    node.hidden = !text;
    if (text) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function money(cents) {
    if (cents === null || cents === undefined) return 'Not quoted';
    return '$' + (Number(cents) / 100).toLocaleString(undefined, { minimumFractionDigits: 2 }) + ' / month';
  }
  function switchView(name) {
    document.querySelectorAll('.sa-view').forEach(function (view) { view.hidden = view.id !== 'view-' + name; });
    document.querySelectorAll('[data-view]').forEach(function (button) {
      var active = button.getAttribute('data-view') === name;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (name === 'requests') loadRequests();
  }
  function businessInput() {
    return {
      businessName: el('business-name').value.trim(),
      websiteUrl: el('website-url').value.trim(),
      domain: el('website-url').value.trim(),
      industry: el('industry').value.trim(),
      keywords: el('keywords').value.split(',').map(function (value) { return value.trim(); }).filter(Boolean),
      brief: el('brief').value.trim(),
    };
  }
  function queryString(input) {
    var params = new URLSearchParams();
    ['businessName', 'domain', 'industry', 'brief'].forEach(function (key) {
      if (input[key]) params.set(key, input[key]);
    });
    if (input.keywords.length) params.set('keywords', input.keywords.join(','));
    return params.toString();
  }

  async function findMatches(event) {
    if (event) event.preventDefault();
    var input = businessInput();
    if (!input.businessName && !input.websiteUrl && !input.industry && !input.brief && !input.keywords.length) {
      message('Add your business, trade, or a few values so the pattern engine has something to work with.', 'error');
      return;
    }
    var button = el('match-submit');
    button.disabled = true;
    button.querySelector('span').textContent = 'Reading the pattern map…';
    message('');
    el('match-results').innerHTML = '<div class="sa-welcome"><h3>Tracing namesakes, industries, language, and myth…</h3><p>Ranking the built flagship constellation against your business.</p></div>';
    try {
      var data = await S.api('/api/account/sponsorship/matches/?' + queryString(input));
      state.matches = data.items || [];
      renderPantheonFilter();
      el('results-toolbar').hidden = false;
      renderResults();
    } catch (err) {
      el('match-results').innerHTML = '<div class="sa-empty">' + S.esc(err.message) + '</div>';
      message(err.message, 'error');
    } finally {
      button.disabled = false;
      button.querySelector('span').textContent = 'Reveal resonant temples';
    }
  }

  function renderPantheonFilter() {
    var select = el('pantheon-filter');
    var current = select.value;
    var pantheons = [...new Set(state.matches.map(function (item) { return item.pantheon; }).filter(Boolean))].sort();
    select.innerHTML = '<option value="">All traditions</option>' + pantheons.map(function (name) {
      return '<option value="' + S.esc(name) + '">' + S.esc(name) + '</option>';
    }).join('');
    select.value = current;
  }

  function filteredMatches() {
    var text = el('result-filter').value.trim().toLowerCase();
    var pantheon = el('pantheon-filter').value;
    var availability = el('availability-filter').value;
    return state.matches.filter(function (item) {
      if (text && !(item.name + ' ' + item.templeId + ' ' + item.pantheon).toLowerCase().includes(text)) return false;
      if (pantheon && item.pantheon !== pantheon) return false;
      if (availability === 'available' && !item.availableCount) return false;
      return true;
    });
  }

  function slotOptions(item, selectedSlot) {
    if (!item.slots.length) return '<option value="">No frames currently open</option>';
    return item.slots.map(function (slot) {
      return '<option value="' + slot.id + '"' + (Number(selectedSlot) === slot.id ? ' selected' : '') + '>' + S.esc(slot.name) + ' · ' + slot.width + '×' + slot.height + (slot.isBundle ? ' · takeover' : '') + '</option>';
    }).join('');
  }

  function templeCard(item) {
    var selected = state.selected.get(item.templeId);
    var reason = item.reasons[0] || { lead: 'A shared archetypal language.', why: item.tagline || item.meaning };
    var slotId = selected ? selected.slotId : item.slots[0] && item.slots[0].id;
    return '<article class="sa-temple-card' + (selected ? ' selected' : '') + '" data-temple-card="' + S.esc(item.templeId) + '">' +
      '<div class="sa-temple-top"><div><h3 class="sa-temple-name">' + S.esc(item.name) + '</h3><p class="sa-temple-meta">' + S.esc(item.pantheon) + (item.domain ? ' · ' + S.esc(item.domain) : '') + '</p></div><span class="sa-score" title="Canonical resonance score">' + S.esc(item.score) + '</span></div>' +
      '<div class="sa-temple-tags"><span class="sa-tag">' + S.esc(item.strength) + '</span>' + (item.existingPatron ? '<span class="sa-tag seed">Existing temple · expand here</span>' : '') + '<span class="sa-tag">' + item.availableCount + ' open</span></div>' +
      '<p class="sa-reason"><strong>' + S.esc(reason.lead) + '</strong>' + S.esc(reason.why) + '</p>' +
      '<div class="sa-temple-actions"><select class="sa-slot-select" data-slot-for="' + S.esc(item.templeId) + '" aria-label="Frame at ' + S.esc(item.name) + '">' + slotOptions(item, slotId) + '</select>' +
      '<button type="button" class="sa-select-button" data-select-temple="' + S.esc(item.templeId) + '" ' + (!item.slots.length || selected ? 'disabled' : '') + '>' + (selected ? 'Selected' : item.slots.length ? '+ Add' : 'Waitlist') + '</button></div></article>';
  }

  function renderResults() {
    var items = filteredMatches();
    el('results-count').textContent = items.length + ' temple' + (items.length === 1 ? '' : 's') + ' · ranked by resonance';
    el('match-results').innerHTML = items.length ? items.map(templeCard).join('') : '<div class="sa-empty">No temples match these filters. Try another tradition or include unavailable frames.</div>';
    document.querySelectorAll('[data-select-temple]').forEach(function (button) {
      button.addEventListener('click', function () { selectTemple(button.getAttribute('data-select-temple')); });
    });
    document.querySelectorAll('[data-slot-for]').forEach(function (select) {
      select.addEventListener('change', function () {
        var item = state.selected.get(select.getAttribute('data-slot-for'));
        if (item) { item.slotId = Number(select.value); item.file = null; item.preview = null; renderComposer(); }
      });
    });
  }

  function selectedSlot(selection) {
    return selection.item.slots.find(function (slot) { return slot.id === Number(selection.slotId); }) || selection.item.slots[0];
  }

  function selectTemple(templeId) {
    if (state.selected.size >= 12) { message('A single constellation can contain up to twelve frames. Submit it, then compose another.', 'error'); return; }
    var item = state.matches.find(function (match) { return match.templeId === templeId; });
    if (!item || !item.slots.length) return;
    state.selected.set(templeId, { item: item, slotId: item.slots[0].id, file: null, preview: null, heading: '', subtitle: '' });
    renderResults();
    renderComposer();
  }

  function removeTemple(templeId) {
    state.selected.delete(templeId);
    renderResults();
    renderComposer();
  }

  function selectionMarkup(selection, templeId) {
    var slot = selectedSlot(selection);
    var preview = selection.preview ? '<img src="' + S.esc(selection.preview) + '" alt="Creative preview for ' + S.esc(selection.item.name) + '">' : '<span>Your<br>creative</span>';
    return '<section class="sa-selection-item" data-selection="' + S.esc(templeId) + '">' +
      '<div class="sa-selection-head"><strong>' + S.esc(selection.item.name) + '</strong><button class="sa-remove" type="button" data-remove="' + S.esc(templeId) + '">Remove</button></div>' +
      '<span class="sa-frame-label">' + S.esc(slot.name) + ' · ' + slot.width + '×' + slot.height + '</span>' +
      '<div class="sa-creative-drop"><div class="sa-creative-preview">' + preview + '</div><label class="sa-file-label"><strong>' + (selection.file ? S.esc(selection.file.name) : 'Choose a distinct image') + '</strong>PNG, JPEG, or WebP · up to 2 MB · cropped to fit<input type="file" accept="image/png,image/jpeg,image/webp" data-file-for="' + S.esc(templeId) + '"></label></div>' +
      '<div class="sa-copy-fields"><input maxlength="80" data-heading-for="' + S.esc(templeId) + '" value="' + S.esc(selection.heading) + '" placeholder="Frame headline (optional)" aria-label="Headline for ' + S.esc(selection.item.name) + '"><input maxlength="140" data-subtitle-for="' + S.esc(templeId) + '" value="' + S.esc(selection.subtitle) + '" placeholder="Supporting line (optional)" aria-label="Supporting line for ' + S.esc(selection.item.name) + '"></div>' +
      '<span class="sa-upload-state" data-upload-for="' + S.esc(templeId) + '"></span></section>';
  }

  function renderComposer() {
    el('selection-count').textContent = state.selected.size + ' / 12';
    el('selection-empty').hidden = state.selected.size > 0;
    el('campaign-controls').hidden = state.selected.size === 0;
    el('selection-list').innerHTML = [...state.selected.entries()].map(function (entry) { return selectionMarkup(entry[1], entry[0]); }).join('');
    document.querySelectorAll('[data-remove]').forEach(function (button) {
      button.addEventListener('click', function () { removeTemple(button.getAttribute('data-remove')); });
    });
    document.querySelectorAll('[data-file-for]').forEach(function (input) {
      input.addEventListener('change', function () { readCreative(input.getAttribute('data-file-for'), input.files[0]); });
    });
    document.querySelectorAll('[data-heading-for]').forEach(function (input) {
      input.addEventListener('input', function () { state.selected.get(input.getAttribute('data-heading-for')).heading = input.value; });
    });
    document.querySelectorAll('[data-subtitle-for]').forEach(function (input) {
      input.addEventListener('input', function () { state.selected.get(input.getAttribute('data-subtitle-for')).subtitle = input.value; });
    });
  }

  function readCreative(templeId, file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { message('Keep each creative under 2 MB. Larger artwork can be optimized and selected again.', 'error'); renderComposer(); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var selection = state.selected.get(templeId);
      if (!selection) return;
      selection.file = file;
      selection.preview = String(reader.result);
      renderComposer();
    };
    reader.onerror = function () { message('The image could not be read. Please choose it again.', 'error'); };
    reader.readAsDataURL(file);
  }

  async function submitRequest(event) {
    event.preventDefault();
    if (state.busy || !state.selected.size) return;
    if (!el('request-confirm').checked) { message('Confirm that the constellation is ready for editorial review.', 'error'); return; }
    var business = businessInput();
    if (business.businessName.length < 2) { message('Add your business or trading name before submitting.', 'error'); el('business-name').focus(); switchView('discover'); return; }
    state.busy = true;
    var button = el('request-submit');
    button.disabled = true;
    message('');
    try {
      var payload = Object.assign({}, business, {
        pricingPreference: document.querySelector('input[name="pricing"]:checked').value,
        items: [...state.selected.values()].map(function (selection) {
          return {
            templeId: selection.item.templeId,
            slotId: Number(selection.slotId),
            matchScore: selection.item.score,
            rationale: selection.item.reasons,
            customHeading: selection.heading,
            customSubtitle: selection.subtitle,
          };
        }),
      });
      button.textContent = 'Creating your decision ledger…';
      var created = await S.api('/api/account/sponsorship/requests/', { method: 'POST', body: payload });
      var byTemple = new Map(created.request.items.map(function (item) { return [item.templeId, item]; }));
      var entries = [...state.selected.entries()];
      for (var i = 0; i < entries.length; i++) {
        var templeId = entries[i][0];
        var selection = entries[i][1];
        if (!selection.preview) continue;
        button.textContent = 'Uploading creative ' + (i + 1) + ' of ' + entries.length + '…';
        var uploadState = document.querySelector('[data-upload-for="' + templeId + '"]');
        if (uploadState) uploadState.textContent = 'Uploading securely…';
        await S.api('/api/account/sponsorship/requests/' + encodeURIComponent(created.request.id) + '/items/' + encodeURIComponent(byTemple.get(templeId).id) + '/creative/', {
          method: 'POST',
          body: { image: selection.preview, filename: selection.file.name },
        });
      }
      state.selected.clear();
      el('request-confirm').checked = false;
      renderComposer();
      renderResults();
      await loadRequests();
      switchView('requests');
      message(created.request.publicId + ' is in the admin decision queue. ' + created.request.items.length + ' temple selection' + (created.request.items.length === 1 ? '' : 's') + ' submitted with no payment taken.', 'success');
    } catch (err) {
      message(err.message + ' If the request was created before an upload failed, open Requests to review its current state before submitting again.', 'error');
      await loadRequests().catch(function () {});
    } finally {
      state.busy = false;
      button.disabled = false;
      button.innerHTML = 'Submit constellation for review <span>→</span>';
    }
  }

  function requestItemMarkup(item) {
    return '<div class="sa-request-item">' + (item.creativePath ? '<img src="' + S.esc(item.creativePath) + '" alt="Creative for ' + S.esc(item.templeId) + '">' : '<span></span>') + '<div><strong>' + S.esc(item.templeId) + '</strong><small>' + S.esc(item.slotName || 'Temple frame') + (item.bookingId ? ' · Booking #' + item.bookingId : '') + '</small></div>' + S.statusBadge(item.status) + '</div>';
  }

  function requestMarkup(request) {
    var terms = request.terms || {};
    var evidence = terms.trafficEvidence || [];
    return '<article class="sa-request-card"><div class="sa-request-head"><div><span class="sa-request-id">' + S.esc(request.publicId) + ' · ' + S.esc(S.fmtDate(request.createdAt)) + '</span><h3>' + S.esc(request.businessName) + '</h3></div>' + S.statusBadge(request.status) + '</div>' +
      '<div class="sa-request-body"><div class="sa-request-items">' + request.items.map(requestItemMarkup).join('') + '</div><aside class="sa-terms"><h4>' + (terms.model === 'quoted' ? 'Admin-quoted terms' : 'Complimentary founding terms') + '</h4>' +
      '<p><strong>' + (terms.model === 'quoted' ? S.esc(money(terms.monthlyPriceCents)) : '$0 · no automatic billing') + '</strong></p>' +
      (terms.setupFeeCents ? '<p>Setup: $' + (terms.setupFeeCents / 100).toFixed(2) + '</p>' : '') + '<p>Term: ' + S.esc(terms.termMonths || 12) + ' month' + (terms.termMonths === 1 ? '' : 's') + '</p>' +
      (terms.note ? '<p>' + S.esc(terms.note) + '</p>' : '') + (request.status === 'awaiting_payment' ? '<button type="button" class="sa-primary sa-pay-button" data-pay-request="' + S.esc(request.id) + '">Complete secure payment →</button><p class="sa-pay-note">Opens Stripe securely. If the emailed link expired, a fresh checkout session is created.</p>' : '') +
      (evidence.length ? '<p>Traffic review: ' + evidence.map(function (item) { return S.esc(item.templeId) + ' ' + S.esc(S.fmtNumber(item.humanViews)) + ' human views'; }).join(' · ') + '</p>' : '') +
      (request.reviewerNote ? '<p>Reviewer: ' + S.esc(request.reviewerNote) + '</p>' : '') + '</aside></div></article>';
  }

  async function loadRequests() {
    var data = await S.api('/api/account/sponsorship/requests/');
    state.requests = data.items || [];
    var active = state.requests.filter(function (request) { return ['pending', 'partially_approved'].includes(request.status); }).length;
    el('request-tab-count').textContent = active + ' in review';
    el('requests-list').innerHTML = state.requests.length ? state.requests.map(requestMarkup).join('') : '<div class="sa-empty">No requests yet. Discover your first constellation and every decision will be recorded here.</div>';
  }

  async function startCheckout(requestId, button) {
    button.disabled = true;
    button.textContent = 'Opening secure checkout…';
    try {
      var data = await S.api('/api/account/sponsorship/requests/' + encodeURIComponent(requestId) + '/checkout/', { method: 'POST', body: {} });
      window.location.href = data.stripeUrl;
    } catch (err) {
      message(err.message, 'error');
      button.disabled = false;
      button.textContent = 'Complete secure payment →';
    }
  }

  function renderPlacements() {
    var bookings = state.me.resources.bookings || [];
    el('placement-tab-count').textContent = bookings.length + ' held';
    el('expand-campaign').hidden = bookings.length === 0;
    el('placements-list').innerHTML = bookings.length ? bookings.map(function (booking) {
      return '<article class="sa-placement-card">' + S.statusBadge(booking.status) + '<h3>' + S.esc(booking.siteSlug) + '</h3><p>' + S.esc(booking.slotName) + ' · ' + S.esc(booking.companyName || 'Your placement') + '</p>' +
        '<div class="sa-placement-actions"><a href="/account/brand/">Creative Studio</a>' + (booking.dashboardToken ? '<a href="/' + S.esc(booking.siteSlug) + '/dashboard/?token=' + encodeURIComponent(booking.dashboardToken) + '">Analytics</a>' : '') + '<a href="/' + S.esc(booking.siteSlug) + '/">View temple</a></div></article>';
    }).join('') : '<div class="sa-empty">Your approved and in-progress placements will gather here. Start with Discover to find the right temples.</div>';
  }

  async function init() {
    var me = await S.requireAccount();
    if (!me) return;
    state.me = me;
    S.mountShell('sponsorship', me.account.email, me);
    var first = (me.resources.bookings || [])[0];
    if (first) {
      el('business-name').value = first.companyName || '';
      el('website-url').value = first.websiteUrl || '';
    }
    renderPlacements();
    await loadRequests();
    document.querySelectorAll('[data-view]').forEach(function (button) { button.addEventListener('click', function () { switchView(button.getAttribute('data-view')); }); });
    el('match-form').addEventListener('submit', findMatches);
    el('request-form').addEventListener('submit', submitRequest);
    el('result-filter').addEventListener('input', renderResults);
    el('pantheon-filter').addEventListener('change', renderResults);
    el('availability-filter').addEventListener('change', renderResults);
    el('requests-refresh').addEventListener('click', loadRequests);
    el('requests-list').addEventListener('click', function (event) {
      var button = event.target.closest('[data-pay-request]');
      if (button) startCheckout(button.getAttribute('data-pay-request'), button);
    });
    el('expand-campaign').addEventListener('click', function () { switchView('discover'); el('business-name').focus(); });
    if (first && (el('business-name').value || el('website-url').value)) await findMatches();
  }

  init().catch(function (err) { message(err.message, 'error'); });
})();
