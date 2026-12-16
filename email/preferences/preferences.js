(() => {
  const token = new URLSearchParams(location.search).get('token') || '';
  const toggle = document.getElementById('subscription');
  const save = document.getElementById('save');
  const status = document.getElementById('status');
  let subscribed = false;

  function setStatus(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
  }

  function render() {
    toggle.setAttribute('aria-checked', String(subscribed));
    save.textContent = subscribed ? 'Save preferences' : 'Confirm unsubscribe';
  }

  async function request(method) {
    const response = await fetch(`/api/email/preferences/${method === 'GET' ? `?token=${encodeURIComponent(token)}` : ''}`, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify({ token, subscribed }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Preferences could not be updated.');
    return data;
  }

  async function init() {
    if (!token) {
      setStatus('This preference link is incomplete. Request a new link from a Herald email.', true);
      return;
    }
    try {
      const data = await request('GET');
      subscribed = data.subscribed;
      toggle.disabled = false;
      save.disabled = false;
      render();
      setStatus(subscribed ? 'You are subscribed to The Unicode Herald.' : 'You are not subscribed.');
    } catch (error) {
      setStatus(error.message, true);
    }
  }

  toggle.addEventListener('click', () => {
    subscribed = !subscribed;
    render();
  });

  save.addEventListener('click', async () => {
    toggle.disabled = true;
    save.disabled = true;
    setStatus('Saving your preferences…');
    try {
      const data = await request('PUT');
      subscribed = data.subscribed;
      setStatus(subscribed ? 'Your Herald subscription is active.' : 'You are unsubscribed. Your preferences are saved.');
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      toggle.disabled = false;
      save.disabled = false;
      render();
    }
  });

  init();
})();
