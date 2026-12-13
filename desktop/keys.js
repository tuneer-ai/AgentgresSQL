// The API keys window: one field per key, grouped, saved through the preload bridge.
(async () => {
  const { defs, values, encrypted } = await window.agentgres.getKeys();
  const form = document.getElementById('f');
  let group;
  for (const d of defs) {
    if (d.group !== group) { group = d.group; const h = document.createElement('h2'); h.textContent = group; form.append(h); }
    const label = document.createElement('label');
    label.textContent = d.label;
    const input = document.createElement('input');
    input.name = d.name; input.type = d.secret ? 'password' : 'text'; input.autocomplete = 'off'; input.spellcheck = false;
    input.value = values[d.name] ?? ''; input.placeholder = d.placeholder ?? d.name;
    label.append(input);
    form.append(label);
  }
  if (!new URLSearchParams(location.search).has('first')) document.getElementById('intro').textContent =
    'Keys for models and for the services that sign in with your own app. Leave a field empty to remove it.';
  document.getElementById('where').textContent = encrypted
    ? 'Kept on this computer, encrypted with the system keychain.' : 'Kept on this computer, in the app’s data folder.';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await window.agentgres.saveKeys(Object.fromEntries(new FormData(form)));
  });
  form.querySelector('input')?.focus();
})();
