chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("desk.html");
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find(candidate => candidate.url === url);
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});
