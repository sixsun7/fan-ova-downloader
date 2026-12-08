'use strict';

importScripts('paths.js');

function startSilentDownload(url, filename, callback) {
  const safeName = sanitizeDownloadPath(filename);
  chrome.downloads.download({
    url,
    filename: safeName,
    saveAs: false,
    conflictAction: 'uniquify'
  }, (downloadId) => {
    if (typeof callback === 'function') callback(downloadId, chrome.runtime.lastError);
  });
}

// data: downloads fail once the URL is roughly 2MB. Link lists of long
// signed URLs cross that. Smaller lists stay data: so they survive the
// service worker being stopped. Larger ones use a blob held for a minute.
function startTextDownload(content, filename, callback) {
  if (content.length <= 900000) {
    const dataUrl = 'data:text/plain;charset=utf-8,' + encodeURIComponent(content);
    startSilentDownload(dataUrl, filename, callback);
    return;
  }
  let blobUrl = null;
  try {
    blobUrl = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  } catch (err) {
    reportIssue('[Fanova Downloader] text blob failed', err);
    const dataUrl = 'data:text/plain;charset=utf-8,' + encodeURIComponent(content);
    startSilentDownload(dataUrl, filename, callback);
    return;
  }
  const safeName = sanitizeDownloadPath(filename);
  chrome.downloads.download({
    url: blobUrl,
    filename: safeName,
    saveAs: false,
    conflictAction: 'uniquify'
  }, (downloadId) => {
    const lastError = chrome.runtime.lastError;
    setTimeout(() => {
      try { URL.revokeObjectURL(blobUrl); } catch { /* already revoked */ }
    }, 60000);
    if (typeof callback === 'function') callback(downloadId, lastError);
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'OPEN_ORIGINAL' && message.url) {
    const url = cleanMediaUrl(message.url);
    if (!url) {
      sendResponse({ success: false, error: 'invalid url' });
      return true;
    }
    chrome.tabs.create({ url, active: true }, () => {
      const lastError = chrome.runtime.lastError;
      try {
        if (lastError) sendResponse({ success: false, error: lastError.message });
        else sendResponse({ success: true });
      } catch (err) {
        // The tab navigated away before this callback. Nothing left to tell.
        reportIssue('[Fanova Downloader] open tab response failed', err);
      }
    });
    return true;
  }
  if (message.type === 'DOWNLOAD_MEDIA' && message.url) {
    const url = cleanMediaUrl(message.url);
    if (!url) {
      sendResponse({ success: false, error: 'invalid url' });
      return true;
    }
    const filename = message.filename || `${DEFAULT_FOLDER}/media`;
    startSilentDownload(url, filename, (downloadId, lastError) => {
      if (lastError) {
        sendResponse({ success: false, error: lastError.message });
      } else if (downloadId === undefined) {
        sendResponse({ success: false, error: 'downloadId undefined' });
      } else {
        sendResponse({ success: true, downloadId });
      }
    });
    return true;
  }
  if (message.type === 'DOWNLOAD_LIST' && typeof message.content === 'string') {
    const filename = message.filename || `${DEFAULT_FOLDER}/links.txt`;
    startTextDownload(message.content, filename, (downloadId, lastError) => {
      if (lastError) {
        sendResponse({ success: false, error: lastError.message });
      } else if (downloadId === undefined) {
        sendResponse({ success: false, error: 'downloadId undefined' });
      } else {
        sendResponse({ success: true, downloadId });
      }
    });
    return true;
  }
});

function createContextMenu(props) {
  chrome.contextMenus.create(props, () => {
    const lastError = chrome.runtime.lastError;
    if (lastError) reportIssue('[Fanova Downloader] context menu create failed', lastError.message);
  });
}

chrome.runtime.onInstalled.addListener(() => {
  // Menus survive an update. Creating the same id again rejects, and without
  // a callback that rejection shows up in the extension errors page.
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) reportIssue('[Fanova Downloader] context menu reset failed', chrome.runtime.lastError.message);
    createContextMenu({
      id: 'fanova-dl-open',
      title: 'Open original (Fanova)',
      contexts: ['image', 'video'],
      targetUrlPatterns: ['*://*.fanova.com/*', '*://*.fbcdn.net/*', '*://*.cdninstagram.com/*']
    });
    createContextMenu({
      id: 'fanova-dl-download',
      title: 'Download original → Fanova folder',
      contexts: ['image', 'video'],
      targetUrlPatterns: ['*://*.fanova.com/*', '*://*.fbcdn.net/*', '*://*.cdninstagram.com/*']
    });
  });
  console.log('[Fanova Downloader] installed');
});

function resolveSrcInTab(tabId, srcUrl) {
  return new Promise((resolve) => {
    if (tabId == null) {
      resolve(null);
      return;
    }
    chrome.tabs.sendMessage(tabId, { type: 'RESOLVE_SRC', srcUrl }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.url) {
        resolve(null);
        return;
      }
      resolve(resp);
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const src = info.srcUrl;
  if (!src) return;

  let cleaned = cleanMediaUrl(src);
  let isVideo = /\.mp4|\.mov|\.webm|\.m3u8|\.mpd/i.test(cleaned || '') || info.mediaType === 'video';
  const resolved = await resolveSrcInTab(tab && tab.id, src);
  if (resolved && resolved.url) {
    cleaned = cleanMediaUrl(resolved.url) || resolved.url;
    if (typeof resolved.isVideo === 'boolean') isVideo = resolved.isVideo;
  }
  if (!cleaned) return;

  if (info.menuItemId === 'fanova-dl-open') {
    chrome.tabs.create({ url: cleaned, active: true }, () => {
      if (chrome.runtime.lastError) reportIssue('[Fanova Downloader] failed to open tab', chrome.runtime.lastError.message);
    });
    return;
  }

  if (info.menuItemId === 'fanova-dl-download') {
    const folder = await getDownloadFolder();
    const creator = getCreator(tab?.url);
    const filename = buildFilename(folder, creator, cleaned, isVideo);
    startSilentDownload(cleaned, filename);
  }
});

// Keep extension downloads in the default folder without a Save As prompt.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) {
    suggest();
    return;
  }
  suggest({
    filename: sanitizeDownloadPath(item.filename),
    conflictAction: 'uniquify'
  });
});
