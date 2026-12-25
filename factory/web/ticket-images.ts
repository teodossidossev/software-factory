// ticket-images.js, the dashboard's script right after ticket-page.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/ticket-images.ts into dist/web/: a ticket's images, on the
// planned ticket page's Images card and in New ticket: chosen, pasted or dropped, checked, sent,
// shown, copied and removed. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// The server's rules (src/attachments.ts), checked here too so the page says at once why an image
// is not taken; the server checks every upload again.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 10;

// The extension of an image from its first bytes (PNG, JPEG, WebP, GIF), as the server tells it;
// null for anything else.
function sniffImage(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | 'webp' | null {
  const at = (offset: number, values: readonly number[]): boolean => values.every((value, index) => bytes[offset + index] === value);
  const word = (offset: number, text: string): boolean => at(offset, [...text].map((char) => char.charCodeAt(0)));
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png';
  }
  if (at(0, [0xff, 0xd8, 0xff])) {
    return 'jpg';
  }
  if (word(0, 'GIF87a') || word(0, 'GIF89a')) {
    return 'gif';
  }
  return word(0, 'RIFF') && word(8, 'WEBP') ? 'webp' : null;
}

async function imageExtension(file: Blob): Promise<string | null> {
  return sniffImage(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
}

// The files of a paste (clipboardData) or a drop (dataTransfer), never its text: a text paste
// finds none and goes on as usual.
function eventFiles(data: DataTransfer | null | undefined): File[] {
  if (data === null || data === undefined) {
    return [];
  }
  const files = Array.from(data.files ?? []);
  if (files.length > 0) {
    return files;
  }
  return Array.from(data.items ?? []).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => file !== null && file !== undefined);
}

// A paste into a text field that carries text too (cells copied from a spreadsheet or a word
// processor come with a picture of them) stays a text paste; a screenshot has no text.
function pastesText(event: ClipboardEvent): boolean {
  const target = event.target;
  const tag = target !== null && target !== undefined && 'tagName' in target ? target.tagName : undefined;
  return (tag === 'TEXTAREA' || tag === 'INPUT') && Array.from(event.clipboardData?.types ?? []).includes('text/plain');
}

// Whether a drag carries files.
const dragsFiles = (data: DataTransfer | null | undefined): boolean => Array.from(data?.types ?? []).includes('Files');
const fileLabel = (file: File): string => (typeof file.name === 'string' && file.name !== '' ? file.name : 'the image');
const refusalText = (error: unknown): string => (error instanceof ActionError ? `${error.code}: ${error.message}` : `${errorMessage(error)}; it may have been attached`);
const attachmentPath = (key: string, name: string): string => `api/tickets/${jobPath(key)}/attachments/${encodeURIComponent(name)}`;
const tkRemoveImage = (key: string, name: string): Promise<void> => tkPost(`image:${key}/${name}`, `${attachmentPath(key, name)}/remove`, {}, () => `Removed ${name}.`, 'The removal failed');

// Screenshots: the ticket's images from its row (the stream keeps it current), each opening whole in
// the page's dialog, with Copy image and ×; then Add a screenshot (a file picker) and the drop area. A
// paste anywhere on the page lands there too; the three go through tkAddImages.
function tkImagesCard(key: string, row: TicketEntry): HTMLElement {
  const images = Array.isArray(row.attachments) ? row.attachments : [];
  const content: HTMLElement[] = [];
  if (images.length > 0) {
    const thumbs = el('div', 'thumbs');
    for (const image of images) {
      const url = attachmentPath(key, image.name);
      const link = button('thumb-open', undefined, { tkimg: 'view', name: image.name });
      link.setAttribute('title', `Show ${image.name}`);
      const img = el('img');
      img.src = url;
      img.alt = `Screenshot ${image.name}`;
      link.append(img);
      const copy = button('btn small', 'Copy image', { tkimg: 'copy', name: image.name });
      const remove = button('btn small', '×', { tkimg: 'remove', name: image.name });
      remove.setAttribute('aria-label', `Remove ${image.name}`);
      remove.setAttribute('title', `Remove ${image.name}`);
      remove.disabled = state.setupPending.has(`image:${key}/${image.name}`);
      const bar = el('div', 'thumb-bar');
      bar.append(el('span', 'mono fs12', image.name), copy, remove);
      const item = el('figure', 'thumb');
      item.append(link, bar);
      thumbs.append(item);
    }
    content.push(thumbs);
  } else {
    content.push(el('span', 'muted fs13', 'No screenshot yet.'));
  }
  const uploading = state.tk.uploading;
  const pick = tkPicker();
  const add = button('btn small', 'Add a screenshot', { tk: 'pick' });
  const drop = el('div', 'drop', uploading > 0 ? `Attaching ${counted(uploading, 'image')}…` : 'Paste a screenshot here (Ctrl+V) or drop one.');
  drop.id = 'tkDrop';
  const status = el('span', 'muted fs12', state.tk.imageStatus ?? '');
  status.setAttribute('role', 'status');
  content.push(add, pick, drop, status);
  return tkCard('Screenshots', TK_HELP.images(row.ticket), ...content);
}

// Add a screenshot's file picker: one hidden input kept across redraws (a redraw while the browser's
// picker is open must not lose its choice); what it chooses goes to the ticket the page shows then.
let tkPickInput: HTMLInputElement | null = null;
function tkPicker(): HTMLInputElement {
  if (tkPickInput !== null) {
    return tkPickInput;
  }
  const pick = el('input');
  pick.type = 'file';
  pick.id = 'tkPick';
  pick.multiple = true;
  pick.accept = 'image/png,image/jpeg,image/webp,image/gif';
  pick.hidden = true;
  pick.setAttribute('aria-label', 'Choose screenshots');
  pick.addEventListener('change', () => {
    const files = Array.from(pick.files ?? []);
    pick.value = '';
    if (ui.screen === 'ticket' && ui.ticket !== null && tkData() !== null) {
      void tkAddImages(ui.ticket, files);
    }
  });
  tkPickInput = pick;
  return pick;
}

function tkImageAction(action: string | undefined, name: string | undefined): void {
  const key = ui.ticket;
  // The Screenshots card is drawn on the page of a ticket: ui.ticket is its key.
  if (ui.screen !== 'ticket' || typeof name !== 'string' || key === null) {
    return;
  }
  if (action === 'remove') {
    void tkRemoveImage(key, name);
  } else if (action === 'copy') {
    void tkCopyImage(key, name);
  } else if (action === 'view') {
    tkViewImage(name);
  }
}

// Shows a screenshot whole in the page's dialog (null closes it); the focus goes to its Close, and
// back to its thumbnail once closed.
function tkViewImage(name: string | null): void {
  const was = state.tk.viewing;
  state.tk.viewing = name;
  renderTicket();
  const page = byId('ticket');
  if (name !== null) {
    page.querySelector<HTMLElement>('[data-tk="view-close"]')?.focus();
  } else if (was !== null) {
    page.querySelectorAll<HTMLElement>('[data-tkimg="view"]').forEach((node) => {
      if (node.dataset.name === was) {
        node.focus();
      }
    });
  }
}

// The dialog of the screenshot shown whole, with Close (Escape too); null without one, or once the
// screenshot left the ticket.
function tkImageDialog(key: string): HTMLElement | null {
  const name = state.tk.viewing;
  const images = tkRow()?.attachments ?? [];
  if (name === null || !images.some((image) => image.name === name)) {
    return null;
  }
  const dialog = el('div', 'tk-viewer');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Screenshot ${name}`);
  const img = el('img');
  img.src = attachmentPath(key, name);
  img.alt = `Screenshot ${name}`;
  const bar = el('div', 'row');
  bar.append(el('span', 'mono fs12 grow', name), button('btn', 'Close', { tk: 'view-close' }));
  dialog.append(img, bar);
  return dialog;
}

// Each image goes up at once, in order and without a name: the server tells its type and numbers
// it. The outcome is a toast; the new images reach the card through the stream.
let tkUploads: Promise<void> = Promise.resolve();
function tkAddImages(key: string, files: File[]): Promise<void> {
  if (files.length === 0) {
    return tkUploads;
  }
  state.tk.uploading += files.length;
  renderTicket();
  tkUploads = tkUploads.then(() => tkUpload(key, files)).catch((error: unknown) => console.error(error));
  return tkUploads;
}

// Each file is checked as New ticket's are (addNewImages): at most MAX_IMAGES per ticket (those it
// has, then those attached here), at most 5 MB, and a PNG, JPEG, WebP or GIF by its first bytes; the
// server checks every upload again.
async function tkUpload(key: string, files: File[]): Promise<void> {
  const done: string[] = [];
  const failed: string[] = [];
  const had = ticketByKey(key)?.attachments.length ?? tkRow()?.attachments.length ?? 0;
  for (const file of files) {
    if (had + done.length >= MAX_IMAGES) {
      failed.push(`${fileLabel(file)} (at most ${MAX_IMAGES} images per ticket)`);
    } else if (file.size > MAX_IMAGE_BYTES) {
      failed.push(`${fileLabel(file)} (larger than 5 MB)`);
    } else if (await imageExtension(file).catch(() => null) === null) {
      failed.push(`${fileLabel(file)} (not a PNG, JPEG, WebP or GIF image)`);
    } else {
      try {
        const result = await postBytes(`api/tickets/${jobPath(key)}/attachments`, file);
        done.push(isRecord(result) && typeof result.name === 'string' ? result.name : fileLabel(file));
      } catch (error) {
        failed.push(`${fileLabel(file)} (${refusalText(error)})`);
      }
    }
    if (state.tk.key === key) {
      state.tk.uploading = Math.max(0, state.tk.uploading - 1);
    }
  }
  const attached = done.length > 0 ? `Attached ${done.join(', ')}.` : '';
  toast(failed.length === 0 ? { level: 'ok', text: attached } : { level: 'error', text: `${attached}${attached !== '' ? ' ' : ''}Not attached: ${failed.join('; ')}.` });
  renderTicket();
}

// JPEG, WebP and GIF go on the clipboard as PNG, the image type browsers take there: drawn on a
// canvas.
async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  // A new canvas always has its 2d context; without one the copy fails as a failed drawing does.
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('the image could not be drawn');
  }
  context.drawImage(bitmap, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('the image could not be drawn'))), 'image/png'));
}

// Copy image: the image on the clipboard as PNG, so it can be pasted into ChatGPT by hand. The
// ClipboardItem gets the PNG as a promise, so the copy stays within the click.
async function tkCopyImage(key: string, name: string): Promise<void> {
  const say = (text: string): void => {
    state.tk.imageStatus = text;
    if (ui.screen === 'ticket' && ui.ticket === key) {
      renderTicket();
    }
  };
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.write !== 'function' || typeof ClipboardItem !== 'function') {
    say(`This browser cannot put an image on the clipboard: open ${name} and copy it there.`);
    return;
  }
  const png = (async () => {
    const response = await fetch(attachmentPath(key, name), { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return asPng(await response.blob());
  })();
  png.catch(() => undefined);
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    say(`Copied ${name}.`);
  } catch (error) {
    say(`${name} was not copied (${errorMessage(error)}): open it and copy it there.`);
  }
}

// The page's paste and drop: only files are taken (a text paste into the editor goes on as
// usual); New ticket's form has its own.
function onPagePaste(event: ClipboardEvent): void {
  if (ui.screen !== 'ticket' || state.drawer !== null || event.defaultPrevented || tkData() === null || pastesText(event) || ui.ticket === null) {
    return;
  }
  const files = eventFiles(event.clipboardData);
  if (files.length > 0) {
    event.preventDefault();
    void tkAddImages(ui.ticket, files);
  }
}

const dropArea = (event: DragEvent): HTMLElement | null => (ui.screen === 'ticket' ? closestOf(event.target, '#tkDrop') : null);

function onPageDrag(event: DragEvent): void {
  const drop = dropArea(event);
  if (drop !== null && dragsFiles(event.dataTransfer)) {
    event.preventDefault();
    drop.classList.toggle('over', event.type === 'dragover');
  }
}

function onPageDrop(event: DragEvent): void {
  const drop = dropArea(event);
  if (drop !== null) {
    event.preventDefault();
    drop.classList.remove('over');
    // The drop area is drawn on the page of a ticket: ui.ticket is its key.
    if (ui.ticket !== null) {
      void tkAddImages(ui.ticket, eventFiles(event.dataTransfer));
    }
  }
}

// New ticket's images: pasted anywhere in the form, dropped on it or chosen (Choose files), shown
// from blob: URLs and named 1.png, 2.png, … in paste order with the extension of their real type;
// uploaded once the ticket is created (setup.js createWithImages).
type NewImage = PageState['newImages'][number];
// The index is one of state.newImages.
const newImageName = (index: number): string => `${index + 1}.${state.newImages[index]?.ext ?? ''}`;
let newImagesQueue: Promise<void> = Promise.resolve();
// The pastes and drops still being read, and what they refused since none was (Create waits for
// them: Fix 3).
let newImagesReading = 0;
let newImagesRefused: string[] = [];
// The draft the images belong to: one more on each discard (discardNewImages), so a read still under
// way adds nothing, counts in no later draft's reads and holds up neither its reads nor its Create.
let newImagesDraft = 0;
// Ends the wait of a Create of the draft for its reads (newImagesSettled) when the draft is discarded.
let newImagesDropped = (): void => undefined;

// A pasted, dropped or chosen file read for New ticket, in order: refused past the count or the
// size, or when it is not an image the factory takes; a read that ends after a discard adds nothing.
function addNewImages(files: File[]): Promise<void> {
  if (newImagesReading === 0) {
    newImagesRefused = [];
  }
  newImagesReading += 1;
  const draft = newImagesDraft;
  newImagesQueue = newImagesQueue.then(async () => {
    const refused: string[] = [];
    for (const file of files) {
      if (draft !== newImagesDraft) {
        return;
      }
      if (state.newImages.length >= MAX_IMAGES) {
        refused.push(`${fileLabel(file)} (at most ${MAX_IMAGES} images per ticket)`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        refused.push(`${fileLabel(file)} (larger than 5 MB)`);
        continue;
      }
      const ext = await imageExtension(file).catch(() => null);
      if (draft !== newImagesDraft) {
        return;
      }
      if (ext === null) {
        refused.push(`${fileLabel(file)} (not a PNG, JPEG, WebP or GIF image)`);
        continue;
      }
      state.newImages.push({ file, ext, url: URL.createObjectURL(file) });
    }
    renderNewImages();
    newImagesRefused.push(...refused);
    setSetupStatus('ticket-status', refused.length > 0 ? { level: 'error', text: `Not added: ${refused.join('; ')}.` } : null);
  }).catch((error: unknown) => console.error(error)).finally(() => {
    if (draft === newImagesDraft) newImagesReading -= 1;
  });
  return newImagesQueue;
}

// Create waits for the images still being read, so each one pasted before it goes up with this
// ticket. True when one was refused meanwhile: the form says which, and Create is not sent (a second
// Create goes on without it); true too, at once and saying nothing, when the draft is discarded.
async function newImagesSettled(): Promise<boolean> {
  if (newImagesReading === 0) {
    return false;
  }
  const draft = newImagesDraft;
  const dropped = new Promise<void>((resolve) => (newImagesDropped = resolve));
  state.setupPending.add('ticket-images');
  setSetupStatus('ticket-status', { level: 'pending', text: 'Reading the pasted images…' });
  renderSetup();
  while (newImagesReading > 0 && draft === newImagesDraft) {
    await Promise.race([newImagesQueue, dropped]);
  }
  state.setupPending.delete('ticket-images');
  renderSetup();
  if (draft !== newImagesDraft) return true;
  if (newImagesRefused.length > 0) {
    setSetupStatus('ticket-status', { level: 'error', text: `Not added: ${newImagesRefused.join('; ')}.` });
    newImagesRefused = [];
    return true;
  }
  setSetupStatus('ticket-status', null);
  return false;
}

function removeNewImage(index: number): void {
  const [image] = state.newImages.splice(index, 1);
  if (image !== undefined) {
    URL.revokeObjectURL(image.url);
  }
  renderNewImages();
}

function renderNewImages(): void {
  const list = byId('ticket-images');
  list.replaceChildren(...state.newImages.map((image, index) => {
    const name = newImageName(index);
    const img = el('img');
    img.src = image.url;
    img.alt = `Pasted image ${name}`;
    const remove = button('btn small', '×', { newimg: String(index) });
    remove.setAttribute('aria-label', `Remove ${name}`);
    remove.setAttribute('title', `Remove ${name}`);
    remove.disabled = newImagesSending.has(image);
    const bar = el('div', 'thumb-bar');
    bar.append(el('span', 'mono fs12', name), remove);
    const item = el('figure', 'thumb');
    item.append(img, bar);
    return item;
  }));
  list.hidden = state.newImages.length === 0;
}

function onFormPaste(event: ClipboardEvent): void {
  if (pastesText(event)) {
    return;
  }
  const files = eventFiles(event.clipboardData);
  if (files.length > 0) {
    event.preventDefault();
    void addNewImages(files);
  }
}

function onFormDrag(event: DragEvent): void {
  if (dragsFiles(event.dataTransfer)) {
    event.preventDefault();
    byId('ticket-drop').classList.toggle('over', event.type === 'dragover');
  }
}

function onFormDrop(event: DragEvent): void {
  if (dragsFiles(event.dataTransfer) || eventFiles(event.dataTransfer).length > 0) {
    event.preventDefault();
    byId('ticket-drop').classList.remove('over');
    void addNewImages(eventFiles(event.dataTransfer));
  }
}

// After a create of New ticket: each image in order under the name it showed. A failed upload leaves
// the ticket created; what failed and why is returned for the form to say.
// The images Create was pressed with (Fix 4), each with the name it showed then; the form keeps
// them in place, × off, until they are uploaded or the create is refused.
interface SentImage {
  image: NewImage;
  name: string;
  file: File;
}
let newImagesSending = new Set<NewImage>();

function snapshotNewImages(): SentImage[] {
  const images = state.newImages.map((image, index) => ({ image, name: newImageName(index), file: image.file }));
  newImagesSending = new Set(images.map((entry) => entry.image));
  renderNewImages();
  return images;
}

function releaseNewImages(): void {
  newImagesSending = new Set();
  renderNewImages();
}

// images: snapshotNewImages's list, taken before the ticket was created; once all went up (or
// failed), their previews are released and they leave the form (one pasted meanwhile stays).
async function uploadNewImages(key: string, images: SentImage[]): Promise<{ count: number; failed: string[] }> {
  const failed: string[] = [];
  for (const image of images) {
    try {
      await postBytes(`api/tickets/${jobPath(key)}/attachments?name=${encodeURIComponent(image.name)}`, image.file);
    } catch (error) {
      failed.push(`${image.name} (${refusalText(error)})`);
    }
  }
  images.forEach((entry) => URL.revokeObjectURL(entry.image.url));
  state.newImages = state.newImages.filter((image) => !images.some((entry) => entry.image === image));
  return { count: images.length, failed };
}
