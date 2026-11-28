document.getElementById('open').addEventListener('click', async () => {
  try {
    await chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT });
    window.close();
  } catch (err) {
    alert('Не удалось открыть панель: ' + err.message + '\nНажмите на иконку расширения на панели инструментов.');
  }
});
