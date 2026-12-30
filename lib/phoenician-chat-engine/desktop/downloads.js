export function isOwnBlobUrl(url, origin) {
  return typeof url === 'string' && url.startsWith(`blob:${origin}/`);
}

export function guardDownloads(ses, origin) {
  ses.on('will-download', (event, item) => {
    if (!isOwnBlobUrl(item.getURL(), origin)) {
      event.preventDefault();
      return;
    }
    item.setSaveDialogOptions({ defaultPath: item.getFilename() });
  });
}
