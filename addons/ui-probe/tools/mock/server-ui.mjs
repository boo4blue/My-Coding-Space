// A fake "@minecraft/server-ui". It records every form the script builds, so a
// test can read the exact title, body, buttons and image calls. Nothing draws.
export const ui = {
  pending: null,
  log: [],
  failNext: false,
  failImage: false,
  version: "2.3.0",
};

function makePage(kind, player, title) {
  const page = {
    kind,
    player,
    title: String(title ?? ""),
    lines: [],
    buttons: [],
    images: [],
    closed: false,
  };
  ui.log.push(page);
  return page;
}

function showOf(page) {
  return new Promise((resolve, reject) => {
    if (ui.failNext) {
      ui.failNext = false;
      reject(new Error("mock show failure"));
      return;
    }
    ui.pending = { form: page, resolve };
  });
}

export class ActionFormData {
  constructor() {
    this._page = makePage("action", null, "");
  }
  title(text) {
    this._page.title = String(text);
    return this;
  }
  body(text) {
    this._page.lines.push(String(text));
    return this;
  }
  header(text) {
    this._page.lines.push(String(text));
    return this;
  }
  divider() {
    this._page.lines.push("---");
    return this;
  }
  label(text) {
    this._page.lines.push(String(text));
    return this;
  }
  button(text, icon) {
    this._page.buttons.push({ text: String(text), icon, hasIconArg: arguments.length > 1 });
    return this;
  }
  show(player) {
    this._page.player = player;
    return showOf(this._page);
  }
}

export class MessageFormData {
  constructor() {
    this._page = makePage("message", null, "");
  }
  title(text) {
    this._page.title = String(text);
    return this;
  }
  body(text) {
    this._page.lines.push(String(text));
    return this;
  }
  button1(text, icon) {
    this._page.buttons.push({ text: String(text), icon, hasIconArg: arguments.length > 1 });
    return this;
  }
  button2(text, icon) {
    this._page.buttons.push({ text: String(text), icon, hasIconArg: arguments.length > 1 });
    return this;
  }
  show(player) {
    this._page.player = player;
    return showOf(this._page);
  }
}

export class CustomForm {
  constructor(player, title) {
    this._page = makePage("custom", player, title);
  }
  title(text) {
    this._page.title = String(text);
    return this;
  }
  label(text) {
    this._page.lines.push(String(text));
    return this;
  }
  header(text) {
    this._page.lines.push(String(text));
    return this;
  }
  divider() {
    this._page.lines.push("---");
    return this;
  }
  spacer() {
    return this;
  }
  image(source, pack) {
    if (ui.failImage) {
      ui.failImage = false;
      throw new Error("mock image failure");
    }
    this._page.images.push({ source: String(source), pack, args: arguments.length });
    return this;
  }
  button(labelText, onClick, options) {
    this._page.buttons.push({ text: String(labelText), onClick, options, hasIconArg: false });
    return this;
  }
  closeButton() {
    this._page.lines.push("[close button]");
    return this;
  }
  toggle() {
    return this;
  }
  slider() {
    return this;
  }
  dropdown() {
    return this;
  }
  textField() {
    return this;
  }
  show() {
    return showOf(this._page);
  }
}

// The 2.4.0 build has multiButtonRow. A test can turn it on or off.
export function setMultiButtonRow(present) {
  if (present) {
    CustomForm.prototype.multiButtonRow = function multiButtonRow() {
      return this;
    };
    ui.version = "2.4.0";
    return;
  }
  delete CustomForm.prototype.multiButtonRow;
  ui.version = "2.3.0";
}
