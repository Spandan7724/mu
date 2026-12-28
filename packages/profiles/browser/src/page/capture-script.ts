// Runs inside the page (isolated world), once per frame. Returns
// { info: JSON string, els: Element[] } by reference; `els` holds the kept
// elements that need accessibility data, indexed by node.e.
export const CAPTURE_SCRIPT = String.raw`(function capture(opts) {
  var WIDGET_ROLES = {button:1,link:1,textbox:1,searchbox:1,checkbox:1,radio:1,combobox:1,
    menuitem:1,menuitemcheckbox:1,menuitemradio:1,option:1,slider:1,spinbutton:1,switch:1,tab:1,
    treeitem:1};
  var CONTAINER_ROLES = {dialog:1,alertdialog:1,navigation:1,main:1,banner:1,contentinfo:1,
    complementary:1,region:1,form:1,search:1,list:1,listbox:1,menu:1,menubar:1,tablist:1,tree:1,
    grid:1,table:1,toolbar:1,group:1,radiogroup:1,row:1,alert:1,status:1,tabpanel:1,article:1};
  var CONTAINER_TAGS = {nav:"navigation",main:"main",header:"banner",footer:"contentinfo",
    aside:"complementary",form:"form",table:"table",ul:"list",ol:"list",menu:"list",
    fieldset:"group",dialog:"dialog",section:"region",article:"article",tr:"row",details:"group"};
  var TEXT_TAGS = {h1:"heading",h2:"heading",h3:"heading",h4:"heading",h5:"heading",h6:"heading",
    p:"paragraph",li:"listitem",td:"cell",th:"columnheader",dt:"term",dd:"definition",
    caption:"caption",figcaption:"caption",legend:"legend",blockquote:"blockquote",pre:"code",
    label:"label",output:"status"};
  // header and footer are page landmarks only outside sectioning content; aside only
  // at page level or in main, unless named (HTML-AAM). Nested ones are plain wrappers.
  var SECTIONING = "article,aside,main,nav,section,[role=article],[role=complementary]," +
    "[role=main],[role=navigation],[role=region]";
  var ASIDE_SECTIONING = "article,aside,nav,section,[role=article],[role=complementary]," +
    "[role=navigation],[role=region]";
  function pageLandmark(el, tag) {
    if (tag !== "header" && tag !== "footer" && tag !== "aside") return true;
    if (tag === "aside" && (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby"))) return true;
    var parent = el.parentElement;
    return !(parent && parent.closest(tag === "aside" ? ASIDE_SECTIONING : SECTIONING));
  }
  var NATIVE = /^(a|button|select|textarea|input|summary)$/;
  var CONTROL = "input:not([type=hidden]),button,select,textarea,[role=button],[role=radio]," +
    "[role=checkbox],[role=switch],[role=combobox],[role=textbox],[role=listbox],[contenteditable=true]";
  var OTP = /otp|one.?time|2fa|totp|verification.?code|mfa|security.?code/i;
  var vw = window.innerWidth, vh = window.innerHeight;
  var margin = opts.margin || 0, maxText = opts.maxText || 300;
  var nodes = [], els = [];
  var modal = -1;

  // What a custom dropdown shows as chosen: the text of its own box, without its list,
  // its label or what it announces to screen readers.
  function shownChoice(el) {
    var skip = "[role=listbox],[role=option],[role=menu],[aria-live],[role=status],[role=log],label,legend,[hidden]";
    var box = el;
    for (var i = 0; i < 5 && box.parentElement; i++) {
      var up = box.parentElement;
      if (up.querySelector("label,legend")) break;
      if (up.querySelectorAll("input:not([type=hidden]),select,textarea,[role=combobox]").length > 1) break;
      box = up;
    }
    var parts = [], walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      var parent = n.parentElement;
      if (parent && !parent.closest(skip) && parent.getClientRects().length) parts.push(n.nodeValue);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 400);
  }

  // What a field asks for beyond its label, for a host that fills the form itself.
  function details(el) {
    var text = function (value, max) { return String(value || "").replace(/\s+/g, " ").trim().slice(0, max); };
    var help = (el.getAttribute("aria-describedby") || "").split(/\s+/).map(function (id) {
      var node = id && document.getElementById(id);
      return node ? text(node.innerText, 400) : "";
    }).filter(Boolean).join(" ");
    var out = { type: String(el.type || el.getAttribute("role") || el.tagName).toLowerCase() };
    if (help) out.help = help;
    if (el.placeholder) out.placeholder = text(el.placeholder, 200);
    if (el.maxLength > 0) out.maxLength = el.maxLength;
    if (el.min) out.min = String(el.min);
    if (el.max) out.max = String(el.max);
    if (el.pattern) out.pattern = text(el.pattern, 200);
    if (el.accept) out.accept = text(el.accept, 200);
    if (el.multiple) out.multiple = true;
    if (el.tagName !== "SELECT" && (el.getAttribute("role") === "combobox" || el.getAttribute("aria-haspopup") === "listbox")) out.shown = shownChoice(el);
    if (el.type === "radio" && el.name) out.group = text(el.name, 200);
    if (el.type === "file") out.files = Array.prototype.map.call(el.files || [], function (f) { return f.name; });
    return out;
  }

  function hasOwnText(el) {
    for (var c = el.firstChild; c; c = c.nextSibling)
      if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return true;
    return false;
  }

  // A question title written as a <label> whose for= matches no control (Ashby's Yes/No
  // questions) names the controls that follow it, as a legend names a fieldset.
  function questionTitle(el) {
    var first = el.firstElementChild;
    if (!first || first.tagName !== "LABEL" || first.control || first.querySelector(CONTROL)) return "";
    var controls = el.querySelectorAll(CONTROL);
    for (var i = 0; i < controls.length; i++) {
      if (!first.contains(controls[i])) {
        // CSS-generated text is part of the label as shown, as in accessible names:
        // a required marker is often only a ::after "*". A very long question loses its
        // middle, never its end, where the ask and the marker are.
        var body = (first.innerText || "").replace(/\s+/g, " ").trim();
        if (body.length > 580) body = body.slice(0, 230).trim() + " … " + body.slice(-347).trim();
        var text = generated(first, "::before") + body + generated(first, "::after");
        return text.replace(/\s+/g, " ").trim();
      }
    }
    return "";
  }

  function generated(el, which) {
    var match = /^"((?:[^"\\]|\\.)*)"/.exec(getComputedStyle(el, which).content || "");
    return match ? match[1].replace(/\\(.)/g, "$1").slice(0, 20) : "";
  }

  function editableKind(el, tag) {
    if (tag === "input") {
      var type = (el.type || "text").toLowerCase();
      if (type === "password") return "secret";
      var hint = (el.autocomplete || "") + " " + (el.name || "") + " " + (el.id || "");
      if (/one-time-code/.test(el.autocomplete || "") || OTP.test(hint)) return "otp";
      if (/^(text|email|search|tel|url|number|date|datetime-local|month|week|time)$/.test(type)) return "text";
      return undefined;
    }
    if (tag === "textarea") return "text";
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return "rich";
    return undefined;
  }

  function appendText(sink, value) {
    var node = nodes[sink];
    var text = value.replace(/\s+/g, " ");
    if (!/\S/.test(text)) { if (node.raw && node.raw[node.raw.length - 1] !== " ") node.raw += " "; return; }
    node.raw = (node.raw || "") + text;
  }

  // Marks where an interactive child sits inside its text block's text.
  var MARK = "\u0001";
  var TRANSPARENT = /^transparent$|^rgba\([^)]*,\s*0(\.0+)?\)$/;
  // Inside an opacity: 0 element nothing is visible, whatever the child's own style.
  var concealedDepth = 0;

  function walk(el, parent, sink, parentPointer) {
    var tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return;
    if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) return;
    var style = getComputedStyle(el);
    if (style.display === "none") return;
    // Native inputs and selects styled invisible under a custom-looking widget still
    // take input: sites layer them exactly so the real control keeps working.
    var nativeControl = tag === "input" || tag === "select";
    var visible = style.visibility !== "hidden" && style.visibility !== "collapse" &&
      (style.opacity !== "0" || nativeControl);
    // Text a person cannot see (transparent, microscopic, under an invisible
    // ancestor, pushed off the page) is where instructions aimed at agents hide.
    // Only text is dropped: invisible native controls still work.
    var hidesText = !visible || concealedDepth > 0 || parseFloat(style.fontSize) < 2 ||
      (TRANSPARENT.test(style.color) && style.webkitBackgroundClip !== "text" && style.backgroundClip !== "text");
    var role = (el.getAttribute("role") || "").toLowerCase().split(" ")[0];
    var pointer = style.cursor === "pointer";
    var editable = editableKind(el, tag);
    var kind = "", why = "", focusable = false;
    if (tag === "iframe" || tag === "frame") kind = "f";
    else if ((tag === "a" && el.hasAttribute("href")) || (NATIVE.test(tag) && tag !== "a" && !(tag === "input" && el.type === "hidden"))) kind = "i";
    else if (role && WIDGET_ROLES[role]) kind = "i";
    else if (editable === "rich") kind = "i";
    else if (el.hasAttribute("onclick") || el.getAttribute("draggable") === "true") { kind = "i"; why = "c"; }
    else if (pointer && !parentPointer && tag !== "label") { kind = "i"; why = "c"; }
    else {
      var tabindex = el.getAttribute("tabindex");
      // A focusable tabpanel, dialog or region is still a container: as a control its
      // text (headings, question labels) would be dropped as the control's own name.
      if (tabindex !== null && Number(tabindex) >= 0 && !CONTAINER_TAGS[tag]) {
        if (role && CONTAINER_ROLES[role]) focusable = true;
        else { kind = "i"; why = "f"; }
      }
    }
    if (!kind) {
      if (role && CONTAINER_ROLES[role]) kind = "c";
      else if (CONTAINER_TAGS[tag] && (tag !== "section" || el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) && pageLandmark(el, tag)) kind = "c";
      else if (tag === "img" && el.getAttribute("alt")) kind = "t";
      else if (TEXT_TAGS[tag]) kind = "t";
    }
    var title = (!kind || kind === "c") && sink !== -2 && tag !== "label" ? questionTitle(el) : "";
    if (title && !kind) kind = "c";
    if (tag === "dialog" && !el.open) return;
    // Inside an interactive element only nested controls matter; its text is its name.
    if (sink === -2 && kind !== "i" && kind !== "f") {
      walkChildren(el.shadowRoot || el, parent, -2, pointer);
      return;
    }
    var inline = style.display === "inline" || style.display === "contents";
    // Inline, non-semantic elements inside a text block contribute their text to it.
    if (!kind && sink >= 0 && inline) {
      if (!hidesText) walkChildren(el.shadowRoot || el, parent, sink, pointer);
      return;
    }
    if (!kind && hasOwnText(el)) kind = "t";
    var rect = el.getBoundingClientRect();
    var zeroSize = rect.width === 0 || rect.height === 0;
    if (kind === "t" && (hidesText || rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0 ||
        (rect.width <= 1 && rect.height <= 1))) kind = "";
    var index = parent, childSink = -1;
    if (kind && visible && !(kind === "i" && zeroSize && !nativeControl)) {
      var node = {
        p: parent, k: kind, tag: tag,
        x: Math.round(rect.left), y: Math.round(rect.top),
        w: Math.round(rect.width), h: Math.round(rect.height),
        v: rect.bottom >= -margin && rect.top <= vh + margin && rect.right >= 0 && rect.left <= vw ? 1 : 0
      };
      if (role) node.role = role;
      else if (tag === "img") node.role = "img";
      else if (kind === "t") node.role = TEXT_TAGS[tag] || "text";
      else if (kind === "c") node.role = CONTAINER_TAGS[tag] || "group";
      if (title) {
        node.q = title;
        if (/\*$/.test(title) || el.querySelector("[required],[aria-required=true]")) node.req = 1;
      }
      // Focusable without being a control (a tabpanel, grid or menu taking arrow keys):
      // it keeps a ref even unnamed.
      if (focusable) node.foc = 1;
      if (/^h[1-6]$/.test(tag)) node.lvl = Number(tag[1]);
      if (opts.details && kind === "i" && (editable || /^(input|select)$/.test(tag) || /^(combobox|listbox|radio|checkbox|switch)$/.test(role) || el.getAttribute("aria-haspopup") === "listbox"))
        node.fd = details(el);
      if (kind === "i") {
        // A field's content is its value, never its name: an unlabeled password field
        // would otherwise be named after the password.
        var own = editable ? "" : (el.innerText ||
          (tag === "input" && /^(submit|button|reset)$/.test(el.type) ? el.value : "") || "");
        var label = own.replace(/\s+/g, " ").trim() ||
          el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("aria-label") || "";
        node.t = label.slice(0, 120);
        if (editable) node.ed = editable;
        if ((editable === "secret" || editable === "otp") && el.value) node.sv = el.value;
        if (editable === "rich") node.val = (el.innerText || "").replace(/\n{3,}/g, "\n\n").slice(0, 2000);
        if (tag === "a" && el.href) node.href = el.href;
        if (why) node.cur = why;
        var form = el.form || (el.closest && el.closest("form"));
        if (form) {
          node.post = (form.getAttribute("method") || "get").toLowerCase() === "post" ? 1 : 0;
          var isSubmit = (tag === "button" && (!el.getAttribute("type") || el.type === "submit")) || (tag === "input" && (el.type === "submit" || el.type === "image"));
          if (isSubmit) node.sub = 1;
          else {
            var submitter = form.querySelector("button:not([type]),button[type=submit],input[type=submit]");
            if (submitter) node.fsub = (submitter.innerText || submitter.value || submitter.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 60);
          }
        }
        var dlg = el.closest && el.closest("dialog,[role=dialog],[role=alertdialog]");
        if (dlg) {
          var labelled = dlg.getAttribute("aria-labelledby");
          var title = dlg.getAttribute("aria-label") || (labelled && document.getElementById(labelled) ? document.getElementById(labelled).innerText : "") || "";
          if (!title) { var h = dlg.querySelector("h1,h2,h3"); if (h) title = h.innerText; }
          node.dlg = title.replace(/\s+/g, " ").trim().slice(0, 80);
        }
        if (tag === "select") {
          node.opts = Array.prototype.slice.call(el.options, 0, opts.maxOptions || 30).map(function (o) { return o.label || o.text; });
          node.optCount = el.options.length;
        }
      }
      var named = kind === "c" && (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ||
        tag === "fieldset" || tag === "dialog" || role === "dialog" || role === "alertdialog" ||
        tag === "table" || el.hasAttribute("title") || !!title || focusable);
      if (kind === "f") {
        node.cx = Math.round(rect.left + el.clientLeft + parseFloat(style.paddingLeft || "0"));
        node.cy = Math.round(rect.top + el.clientTop + parseFloat(style.paddingTop || "0"));
      }
      if (kind === "i" || kind === "f" || named) {
        node.e = els.length;
        els.push(el);
      }
      if ((tag === "dialog" && el.open && el.matches(":modal")) || el.getAttribute("aria-modal") === "true") modal = nodes.length;
      index = nodes.push(node) - 1;
      if (kind === "i") {
        childSink = -2;
        if (sink >= 0) appendText(sink, MARK);
      }
      if (kind === "c" && hasOwnText(el) && !hidesText) childSink = index;
      if (kind === "t") {
        childSink = index;
        if (tag === "img") node.raw = el.getAttribute("alt");
      }
    } else if (!kind && sink >= 0 && !hidesText) {
      childSink = sink;
    } else if (sink === -2) {
      childSink = -2;
    }
    if (kind === "f" || (kind === "i" && editable)) return;
    var hidesChildren = style.opacity === "0";
    if (hidesChildren) concealedDepth++;
    walkChildren(el.shadowRoot || el, index, childSink, pointer);
    if (hidesChildren) concealedDepth--;
  }

  function walkChildren(root, parent, sink, pointer) {
    for (var c = root.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) { if (sink >= 0) appendText(sink, c.nodeValue); continue; }
      if (c.nodeType !== 1) continue;
      if (c.tagName === "SLOT") {
        var assigned = c.assignedNodes({ flatten: true });
        if (assigned.length) {
          for (var i = 0; i < assigned.length; i++) {
            if (assigned[i].nodeType === 1) walk(assigned[i], parent, sink, pointer);
            else if (assigned[i].nodeType === 3 && sink >= 0) appendText(sink, assigned[i].nodeValue);
          }
        } else walkChildren(c, parent, sink, pointer);
        continue;
      }
      walk(c, parent, sink, pointer);
    }
  }

  if (document.body) walkChildren(document.body, -1, -1, false);
  for (var n = 0; n < nodes.length; n++) {
    var item = nodes[n];
    if (item.k !== "t" && !(item.k === "c" && item.raw)) continue;
    var full = (item.raw || "").trim();
    item.len = full.length;
    item.t = full.slice(0, maxText);
    delete item.raw;
  }
  var scroller = document.scrollingElement || document.documentElement;
  var info = {
    url: location.href, title: document.title,
    vw: vw, vh: vh,
    sx: Math.round(window.scrollX), sy: Math.round(window.scrollY),
    pw: scroller ? scroller.scrollWidth : vw, ph: scroller ? scroller.scrollHeight : vh,
    modal: modal, nodes: nodes
  };
  return { info: JSON.stringify(info), els: els };
})`;
