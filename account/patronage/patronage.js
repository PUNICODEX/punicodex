(function () {
  'use strict';
  var S = window.Sandbox;
  var state = {
    me: null,
    matchSequence: 0,
    matches: [],
    selected: new Map(),
    plans: [],
    tokens: [],
    relatedTo: null,
    suggestions: [],
    suggestionActive: -1,
    suggestionSequence: 0,
    suggestionTimer: null,
    filterTimer: null,
    busy: false,
  };

  function el(id) { return document.getElementById(id); }
  function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2).replace(/\.00$/, ''); }
  function message(text, kind) {
    var node = el('pa-message');
    node.textContent = text;
    node.className = 'pa-message' + (kind ? ' ' + kind : '');
    node.hidden = !text;
    if (text) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function switchView(name) {
    document.body.classList.toggle('pa-subview', name !== 'discover');
    document.querySelectorAll('.pa-view').forEach(function (view) { view.hidden = view.id !== 'pa-' + name; });
    document.querySelectorAll('[data-pa-view]').forEach(function (button) {
      var active = button.getAttribute('data-pa-view') === name;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
  function queryString() {
    var params = new URLSearchParams();
    if (state.tokens.length) params.set('values', state.tokens.join(','));
    if (el('pa-brief').value.trim()) params.set('brief', el('pa-brief').value.trim());
    if (state.relatedTo) params.set('relatedTo', state.relatedTo);
    if (el('pa-filter').value.trim()) params.set('q', el('pa-filter').value.trim());
    if (el('pa-pantheon').value) params.set('pantheon', el('pa-pantheon').value);
    return params.toString();
  }
  async function loadMatches(event) {
    if (event) event.preventDefault();
    var sequence = ++state.matchSequence;
    var button = el('pa-match-submit');
    button.disabled = true;
    button.innerHTML = 'Reading personal resonance…';
    el('pa-results').innerHTML = '<div class="sb-state">Matching your values with temple meanings and mythology…</div>';
    try {
      var data = await S.api('/api/account/patronage/matches/?' + queryString());
      if (sequence !== state.matchSequence) return;
      state.matches = data.items || [];
      renderPantheons();
      renderResults();
    } catch (err) {
      if (sequence !== state.matchSequence) return;
      el('pa-results').innerHTML = '<div class="pa-empty-page">' + S.esc(err.message) + '</div>';
      message(err.message, 'error');
    } finally {
      if (sequence === state.matchSequence) {
        button.disabled = false;
        button.innerHTML = 'Find resonant temples <span>→</span>';
      }
    }
  }
  function renderPantheons() {
    var select = el('pa-pantheon');
    var current = select.value;
    var names = [...new Set(state.matches.map(function (item) { return item.pantheon; }).filter(Boolean))].sort();
    select.innerHTML = '<option value="">All traditions</option>' + names.map(function (name) {
      return '<option value="' + S.esc(name) + '">' + S.esc(name) + '</option>';
    }).join('');
    select.value = current;
  }
  function filteredMatches() {
    var query = el('pa-filter').value.trim().toLowerCase();
    var pantheon = el('pa-pantheon').value;
    return state.matches.filter(function (item) {
      if (pantheon && item.pantheon !== pantheon) return false;
      return !query || (item.name + ' ' + item.templeId + ' ' + item.pantheon).toLowerCase().includes(query);
    });
  }
  function templeCard(item) {
    var selected = state.selected.has(item.templeId);
    var reason = item.reasons[0] || { lead: item.tagline || 'A temple worth keeping.', why: item.meaning };
    var unavailable = !item.remaining || item.ownStatus;
    var label = selected ? 'Selected ✓' : item.ownStatus === 'active' ? 'Your plaque' : item.ownStatus === 'pending_payment' ? 'Checkout pending' : item.remaining ? '+ Select temple' : 'Wall complete';
    return '<article class="pa-temple-card' + (selected ? ' selected' : '') + '"><div class="pa-temple-head"><div><h3>' + S.esc(item.name) + '</h3><p>' + S.esc(item.pantheon) + (item.domain ? ' · ' + S.esc(item.domain) : '') + '</p></div><span class="pa-fit" title="Canonical evidence index">' + S.esc(item.fitScore) + '</span></div>' +
      '<p class="pa-temple-reason"><strong>' + S.esc(reason.lead) + '</strong>' + S.esc(reason.why) + '</p><div class="pa-temple-meta"><span class="open">' + item.remaining + ' plaques open</span><span>' + S.esc(item.matchLabel) + '</span>' + (item.sharedPatterns && item.sharedPatterns.length ? '<span>' + item.sharedPatterns.length + ' shared patterns</span>' : '') + '</div>' +
      '<button class="pa-select" type="button" data-pa-select="' + S.esc(item.templeId) + '"' + ((unavailable || selected) ? ' disabled' : '') + '>' + S.esc(label) + '</button></article>';
  }
  function renderResults() {
    var items = filteredMatches();
    el('pa-results-count').textContent = items.length + ' temples' + (state.relatedTo ? ' · kindred expansion' : '');
    el('pa-results').innerHTML = items.length ? items.map(templeCard).join('') : '<div class="pa-empty-page">No temples match these filters. Try another value or tradition.</div>';
    document.querySelectorAll('[data-pa-select]').forEach(function (button) {
      button.addEventListener('click', function () { selectTemple(button.getAttribute('data-pa-select')); });
    });
  }
  function selectTemple(templeId) {
    if (state.selected.size >= 12) { message('A plan can contain up to twelve temples. Complete it, then compose another.', 'error'); return; }
    var item = state.matches.find(function (match) { return match.templeId === templeId; });
    if (!item || !item.remaining || item.ownStatus) return;
    state.selected.set(templeId, item);
    renderResults();
    renderComposer();
  }
  function removeTemple(templeId) {
    state.selected.delete(templeId);
    renderResults();
    renderComposer();
  }
  function renderComposer() {
    el('pa-selection-count').textContent = state.selected.size + ' / 12';
    el('pa-plan-form').hidden = state.selected.size === 0;
    el('pa-total-label').textContent = state.selected.size + ' temple' + (state.selected.size === 1 ? '' : 's');
    el('pa-total-price').textContent = money(state.selected.size * 500) + ' / month';
    if (!state.selected.size) {
      el('pa-selected').innerHTML = '<div class="pa-empty">Select temples from the results. Your inscription and checkout plan will appear here.</div>';
      return;
    }
    el('pa-selected').innerHTML = '<div class="pa-selected-list">' + [...state.selected.values()].map(function (item) {
      return '<div class="pa-selected-item"><span>' + S.esc(item.name) + '</span><button type="button" data-pa-remove="' + S.esc(item.templeId) + '" aria-label="Remove ' + S.esc(item.name) + '">Remove</button></div>';
    }).join('') + '</div>';
    document.querySelectorAll('[data-pa-remove]').forEach(function (button) {
      button.addEventListener('click', function () { removeTemple(button.getAttribute('data-pa-remove')); });
    });
  }
  async function createPlan(event) {
    event.preventDefault();
    if (state.busy || !state.selected.size) return;
    var displayName = el('pa-display-name').value.trim();
    if (displayName.length < 2) { message('Add the display name you want engraved on your plaques.', 'error'); el('pa-display-name').focus(); return; }
    state.busy = true;
    var button = el('pa-plan-submit');
    button.disabled = true;
    button.textContent = 'Building your resumable plan…';
    try {
      var data = await S.api('/api/account/patronage/plans/', {
        method: 'POST',
        body: {
          templeIds: [...state.selected.keys()],
          displayName: displayName,
          title: el('pa-title-input').value.trim(),
          message: el('pa-dedication').value.trim(),
          socialPlatform: el('pa-social-platform').value,
          socialUrl: el('pa-social-url').value.trim(),
        },
      });
      state.selected.clear();
      renderComposer();
      renderResults();
      await loadPlans();
      switchView('plans');
      message(data.plan.publicId + ' is ready. Begin with temple 1 of ' + data.plan.total + '; you can return here after every Stripe checkout.', 'success');
    } catch (err) {
      message(err.message, 'error');
    } finally {
      state.busy = false;
      button.disabled = false;
      button.innerHTML = 'Create patronage plan <span>→</span>';
    }
  }
  function planCard(plan) {
    var next = plan.items.find(function (item) { return item.status !== 'active' && item.status !== 'cancelled'; });
    var percent = plan.total ? Math.round(plan.completed / plan.total * 100) : 0;
    return '<article class="pa-plan-card"><div class="pa-plan-head"><div><span class="pa-plan-id">' + S.esc(plan.publicId) + ' · ' + S.esc(S.fmtDate(plan.createdAt)) + '</span><h3>' + S.esc(plan.displayName) + ' · ' + plan.completed + ' of ' + plan.total + ' active</h3></div>' + S.statusBadge(plan.status) + '</div><div class="pa-progress" aria-label="' + percent + '% complete"><span style="width:' + percent + '%"></span></div>' +
      '<div class="pa-plan-items">' + plan.items.map(function (item) { return '<div class="pa-plan-item"><strong>' + item.position + '. ' + S.esc(item.name) + '</strong><span>' + S.esc(item.patronStatus === 'active' ? 'Active plaque' : item.status.replace(/_/g, ' ')) + '</span></div>'; }).join('') + '</div>' +
      '<div class="pa-plan-actions"><p>' + money(plan.totalMonthlyCents) + '/month active · independent subscriptions</p>' + (next && plan.status !== 'cancelled' ? '<button type="button" class="pa-primary" data-pa-checkout="' + S.esc(plan.id) + '">Continue · temple ' + next.position + ' of ' + plan.total + ' →</button><button type="button" data-pa-cancel-plan="' + S.esc(plan.id) + '">Abandon remaining checkouts</button>' : '') + '</div></article>';
  }
  async function loadPlans() {
    var data = await S.api('/api/account/patronage/plans/');
    state.plans = data.items || [];
    el('pa-plan-count').textContent = state.plans.length + ' checkout plan' + (state.plans.length === 1 ? '' : 's');
    el('pa-plan-list').innerHTML = state.plans.length ? state.plans.map(planCard).join('') : '<div class="pa-empty-page">No patronage plans yet. Select temples in Discover and your resumable checkout queue will appear here.</div>';
    document.querySelectorAll('[data-pa-checkout]').forEach(function (button) {
      button.addEventListener('click', function () { checkoutNext(button.getAttribute('data-pa-checkout'), button); });
    });
    document.querySelectorAll('[data-pa-cancel-plan]').forEach(function (button) {
      button.addEventListener('click', function () { cancelPlan(button.getAttribute('data-pa-cancel-plan'), button); });
    });
  }
  async function checkoutNext(planId, button) {
    button.disabled = true;
    button.textContent = 'Opening secure Stripe checkout…';
    try {
      var data = await S.api('/api/account/patronage/plans/' + encodeURIComponent(planId) + '/checkout/', { method: 'POST', body: {} });
      window.location.href = data.sessionUrl;
    } catch (err) {
      message(err.message, 'error');
      button.disabled = false;
      await loadPlans();
    }
  }
  async function cancelPlan(planId, button) {
    if (!window.confirm('Abandon every unpaid checkout in this plan? Active plaques and their subscriptions are unaffected.')) return;
    button.disabled = true;
    try {
      await S.api('/api/account/patronage/plans/' + encodeURIComponent(planId) + '/cancel/', { method: 'POST', body: {} });
      await Promise.all([loadPlans(), refreshMe()]);
      message('Unpaid checkouts were closed. Every active plaque remains unchanged.', 'success');
    } catch (err) {
      message(err.message, 'error');
      button.disabled = false;
    }
  }
  function plaqueCard(patron) {
    var platforms = ['website', 'x', 'instagram', 'linkedin', 'github', 'youtube', 'tiktok'];
    return '<article class="pa-plaque-card" data-patron-card="' + S.esc(patron.id) + '"><span class="pa-plaque-seal" aria-hidden="true">✦</span><h3>' + S.esc(patron.templeName || patron.templeId) + '</h3><p><strong>' + S.esc(patron.displayName) + '</strong>' + (patron.title ? ' · ' + S.esc(patron.title) : '') + '<br>' + S.esc(patron.message || 'Personal temple patron') + '<br>' + money(patron.amountCents || 500) + '/month · ' + S.esc(patron.status) + '</p>' +
      '<div class="pa-plaque-actions"><a href="/' + S.esc(patron.templeId) + '/patron/">View patron wall</a><button type="button" data-pa-kindred="' + S.esc(patron.templeId) + '">Find kindred temples</button><button type="button" data-pa-cancel-patron="' + S.esc(patron.id) + '">Cancel subscription</button></div>' +
      '<form class="pa-link-form" data-pa-links="' + S.esc(patron.id) + '"><select aria-label="Social platform">' + platforms.map(function (platform) { return '<option value="' + platform + '"' + (patron.socialPlatform === platform ? ' selected' : '') + '>' + platform + '</option>'; }).join('') + '</select><input type="url" aria-label="Public profile URL" placeholder="https://…" value="' + S.esc(patron.socialUrl || '') + '"><button class="pa-primary" type="submit">Submit link change for review</button><p class="pa-form-note" role="status"></p></form></article>';
  }
  function renderPlaques() {
    var patrons = ((state.me.resources || {}).patrons || []).filter(function (patron) { return patron.status === 'active'; });
    var names = new Map(state.matches.map(function (item) { return [item.templeId, item.name]; }));
    patrons.forEach(function (patron) { patron.templeName = names.get(patron.templeId) || patron.templeId; });
    el('pa-plaque-count').textContent = patrons.length + ' active';
    el('pa-plaque-list').innerHTML = patrons.length ? patrons.map(plaqueCard).join('') : '<div class="pa-empty-page">Your active plaques will gather here after Stripe confirms each patronage. Begin in Discover to support your first temple.</div>';
    document.querySelectorAll('[data-pa-kindred]').forEach(function (button) {
      button.addEventListener('click', function () { state.relatedTo = button.getAttribute('data-pa-kindred'); switchView('discover'); loadMatches(); });
    });
    document.querySelectorAll('[data-pa-cancel-patron]').forEach(function (button) {
      button.addEventListener('click', function () { cancelPatron(button.getAttribute('data-pa-cancel-patron'), button); });
    });
    document.querySelectorAll('[data-pa-links]').forEach(function (form) {
      form.addEventListener('submit', function (event) { event.preventDefault(); submitLinks(form); });
    });
  }
  async function submitLinks(form) {
    var note = form.querySelector('.pa-form-note');
    var button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await S.api('/api/account/requests/', {
        method: 'POST',
        body: {
          type: 'social_links',
          target: Number(form.getAttribute('data-pa-links')),
          payload: { socialPlatform: form.querySelector('select').value, socialUrl: form.querySelector('input').value.trim() },
        },
      });
      note.textContent = 'Submitted. The public link changes after editorial review.';
    } catch (err) {
      note.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  }
  async function cancelPatron(patronId, button) {
    if (!window.confirm('Cancel this monthly patronage? The plaque comes off the wall and no further charges are made. Other temple subscriptions are unaffected.')) return;
    button.disabled = true;
    try {
      await S.api('/api/account/patrons/' + encodeURIComponent(patronId) + '/cancel', { method: 'POST', body: {} });
      await Promise.all([refreshMe(), loadPlans()]);
      message('The patronage was cancelled. Your other temple subscriptions remain active.', 'success');
    } catch (err) {
      message(err.message, 'error');
      button.disabled = false;
    }
  }
  async function refreshMe() {
    state.me = await S.api('/api/account/me/');
    renderPlaques();
  }
  function renderTokens() {
    el('pa-tokens').innerHTML = state.tokens.map(function (token, index) {
      return '<span class="pa-token">' + S.esc(token) + '<button type="button" data-pa-token="' + index + '" aria-label="Remove ' + S.esc(token) + '">×</button></span>';
    }).join('');
    document.querySelectorAll('[data-pa-token]').forEach(function (button) {
      button.addEventListener('click', function () { state.tokens.splice(Number(button.getAttribute('data-pa-token')), 1); renderTokens(); loadMatches(); });
    });
  }
  function closeSuggestions() {
    el('pa-suggestions').hidden = true;
    el('pa-interests').setAttribute('aria-expanded', 'false');
    el('pa-interests').removeAttribute('aria-activedescendant');
    state.suggestionActive = -1;
  }
  function addToken(value) {
    var token = String(value || '').trim().slice(0, 60);
    if (!token) return;
    if (state.tokens.length < 8 && !state.tokens.some(function (item) { return item.toLowerCase() === token.toLowerCase(); })) state.tokens.push(token);
    el('pa-interests').value = '';
    closeSuggestions();
    renderTokens();
    el('pa-interests').focus();
  }
  function setActiveSuggestion(index) {
    if (!state.suggestions.length) return;
    state.suggestionActive = (index + state.suggestions.length) % state.suggestions.length;
    document.querySelectorAll('[data-pa-suggestion]').forEach(function (button) {
      var active = Number(button.getAttribute('data-pa-suggestion')) === state.suggestionActive;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    var id = 'pa-option-' + state.suggestionActive;
    el('pa-interests').setAttribute('aria-activedescendant', id);
    el(id).scrollIntoView({ block: 'nearest' });
  }
  async function loadSuggestions() {
    var query = el('pa-interests').value.trim();
    var sequence = ++state.suggestionSequence;
    try {
      var data = await S.api('/api/account/sponsorship/suggestions/?kind=value&q=' + encodeURIComponent(query));
      if (sequence !== state.suggestionSequence || document.activeElement !== el('pa-interests')) return;
      state.suggestions = data.items || [];
      state.suggestionActive = -1;
      el('pa-suggestions').innerHTML = state.suggestions.map(function (item, index) {
        return '<button type="button" class="pa-suggestion" id="pa-option-' + index + '" role="option" aria-selected="false" data-pa-suggestion="' + index + '"><strong>' + S.esc(item.label) + '</strong><small>' + S.esc(item.description) + '</small></button>';
      }).join('') || '<div class="pa-suggestion"><small>Press Enter to use your own value.</small></div>';
      el('pa-suggestions').hidden = false;
      el('pa-interests').setAttribute('aria-expanded', 'true');
      document.querySelectorAll('[data-pa-suggestion]').forEach(function (button) {
        button.addEventListener('mousedown', function (event) { event.preventDefault(); });
        button.addEventListener('click', function () { addToken(state.suggestions[Number(button.getAttribute('data-pa-suggestion'))].label); });
      });
    } catch (err) {
      el('pa-suggestions').innerHTML = '<div class="pa-suggestion"><small>Press Enter to use your own value.</small></div>';
      el('pa-suggestions').hidden = false;
    }
  }
  function setupSuggestions() {
    var input = el('pa-interests');
    input.addEventListener('focus', loadSuggestions);
    input.addEventListener('input', function () { clearTimeout(state.suggestionTimer); state.suggestionTimer = setTimeout(loadSuggestions, 180); });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (el('pa-suggestions').hidden) loadSuggestions();
        else setActiveSuggestion(state.suggestionActive + (event.key === 'ArrowDown' ? 1 : -1));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (state.suggestionActive >= 0 && state.suggestions[state.suggestionActive]) addToken(state.suggestions[state.suggestionActive].label);
        else addToken(input.value);
      } else if (event.key === 'Escape') closeSuggestions();
      else if (event.key === 'Backspace' && !input.value && state.tokens.length) { state.tokens.pop(); renderTokens(); }
    });
    input.addEventListener('blur', function () { setTimeout(closeSuggestions, 140); });
  }
  async function init() {
    var me = await S.requireAccount();
    if (!me) return;
    state.me = me;
    S.mountShell('patronage', me.account.email, me);
    el('pa-display-name').value = me.account.displayName || '';
    setupSuggestions();
    document.querySelectorAll('[data-pa-view]').forEach(function (button) { button.addEventListener('click', function () { switchView(button.getAttribute('data-pa-view')); }); });
    el('pa-match-form').addEventListener('submit', loadMatches);
    el('pa-plan-form').addEventListener('submit', createPlan);
    el('pa-filter').addEventListener('input', function () {
      renderResults();
      clearTimeout(state.filterTimer);
      state.filterTimer = setTimeout(function () { loadMatches(); }, 300);
    });
    el('pa-pantheon').addEventListener('change', loadMatches);
    el('pa-refresh').addEventListener('click', function () { Promise.all([loadPlans(), refreshMe()]).catch(function (err) { message(err.message, 'error'); }); });
    renderPlaques();
    await Promise.all([loadMatches(), loadPlans()]);
    var params = new URLSearchParams(window.location.search);
    if (params.get('patron') === 'success') message('Stripe returned successfully. Your plaque activates when the payment webhook arrives; refresh status in a moment, then continue to the next temple.', 'success');
    if (params.get('patron') === 'canceled') message('That checkout was canceled. Your plan and remaining temples are still saved.', 'error');
    if (params.get('plan') || params.get('patron')) switchView('plans');
  }
  init().catch(function (err) { message(err.message, 'error'); });
})();
