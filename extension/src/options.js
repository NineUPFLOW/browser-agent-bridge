document.getElementById('open').addEventListener('click', async () => {
  try {
    await chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT });
    window.close();
  } catch (err) {
    alert('Не удалось открыть панель: ' + err.message + '\nНажмите на иконку расширения на панели инструментов.');
  }
});

// Sound notifications toggle — saved through the same settings patch the panel uses.
const soundBox = document.getElementById('sound');
chrome.storage.local.get('settings').then(({ settings }) => {
  if (settings && settings.sound === false) soundBox.checked = false;
});
soundBox.addEventListener('change', () => {
  chrome.runtime.sendMessage({ type: 'set_settings', patch: { sound: soundBox.checked } });
});
