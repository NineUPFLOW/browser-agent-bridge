const button = document.getElementById('ask');
const done = document.getElementById('done');

button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const granted = await chrome.permissions.request({ permissions: ['debugger'] });
    done.textContent = granted ? 'Готово. Вернитесь в чат — плашка станет зелёной.' : 'Не выдано. Можно попробовать снова.';
    if (granted) setTimeout(() => window.close(), 1500);
  } catch (err) {
    done.textContent = 'Chrome отказал: ' + err.message;
  }
  button.disabled = false;
});
