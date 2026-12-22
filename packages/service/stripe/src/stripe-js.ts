import { CARD_CORE } from "./card-input.js"
import {
  defaultStripeJsConfig,
  STRIPE_JS_LOCALES,
  type StripeJsConfig,
} from "./stripe-js-config.js"
import { CARD_CSS, ICONS, PAYMENT_CSS, THEMES } from "./stripe-js-ui.js"

export type StripeJsServeOptions = {
  config?: StripeJsConfig
  frameOrigin?: string
  framePath?: string
}

/**
 * Shared ES5 browser engine used by both the in-page Stripe.js stand-in and the cross-origin
 * Elements iframe page (`/c/elements/frame`). Keeps in-page and iframe modes identical in
 * validation, formatting, Appearance API theming, locales, wallets, and Link.
 */
const ELEMENT_ENGINE_JS = `
  ${CARD_CORE}
  var ICONS = ${JSON.stringify(ICONS)};
  var CARD_CSS = ${JSON.stringify(CARD_CSS)};
  var PAYMENT_CSS = ${JSON.stringify(PAYMENT_CSS)};
  var THEMES = ${JSON.stringify(THEMES)};
  var LOCALES = ${JSON.stringify(STRIPE_JS_LOCALES)};
  var digits = MBCard.digits;
  var brandOf = MBCard.brandOf;

  function normalizeLocale(tag) {
    if (!tag || typeof tag !== "string") return null;
    var lower = tag.toLowerCase().replace(/_/g, "-");
    if (LOCALES[lower]) return lower;
    var base = lower.split("-")[0];
    if (LOCALES[base]) return base;
    return null;
  }
  function resolveLocale(requested) {
    if (requested && requested !== "auto") return normalizeLocale(requested) || "en";
    if (typeof navigator !== "undefined") {
      var list = Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : (navigator.language ? [navigator.language] : []);
      for (var i = 0; i < list.length; i += 1) {
        var matched = normalizeLocale(list[i]);
        if (matched) return matched;
      }
    }
    return "en";
  }
  function localeOf(element) {
    return resolveLocale(element && element.config && element.config.locale);
  }
  function stringsFor(locale) {
    return LOCALES[locale] || LOCALES.en;
  }
  function localizeError(error, locale) {
    if (!error) return null;
    var dict = stringsFor(locale).errors;
    var msg = dict && dict[error.code];
    return msg ? { type: error.type, code: error.code, message: msg } : error;
  }
  function cardError(code, message, locale) {
    return localizeError({ type: "validation_error", code: code, message: message }, locale || "en");
  }

  var FIELDS = {
    card: { testId: "stripe-mock-card", autocomplete: "cc-number", inputmode: "numeric", maxlength: 23 },
    exp: { testId: "stripe-mock-exp", autocomplete: "cc-exp", inputmode: "numeric", maxlength: 7 },
    cvc: { testId: "stripe-mock-cvc", autocomplete: "cc-csc", inputmode: "numeric", maxlength: 4 },
    country: { testId: "stripe-mock-country", autocomplete: "country" },
    zip: { testId: "stripe-mock-zip", autocomplete: "postal-code", inputmode: "text", maxlength: 10 },
  };
  var SPLIT = { cardNumber: "card", cardExpiry: "exp", cardCvc: "cvc", postalCode: "zip" };
  var COUNTRIES = [["AU", "Australia"], ["AT", "Austria"], ["BE", "Belgium"], ["BR", "Brazil"], ["CA", "Canada"], ["DK", "Denmark"], ["FI", "Finland"], ["FR", "France"], ["DE", "Germany"], ["HK", "Hong Kong"], ["IE", "Ireland"], ["IT", "Italy"], ["JP", "Japan"], ["MX", "Mexico"], ["NL", "Netherlands"], ["NZ", "New Zealand"], ["NO", "Norway"], ["PL", "Poland"], ["PT", "Portugal"], ["SG", "Singapore"], ["ES", "Spain"], ["SE", "Sweden"], ["CH", "Switzerland"], ["GB", "United Kingdom"], ["US", "United States"]];
  var POSTAL_PLACEHOLDERS = { US: "12345", CA: "A1B 2C3", GB: "WS11 1DB" };
  var HOST_CLASSES = { base: "StripeElement", complete: "StripeElement--complete", empty: "StripeElement--empty", focus: "StripeElement--focus", invalid: "StripeElement--invalid", webkitAutofill: "StripeElement--webkit-autofill" };
  var CARD_PSEUDO = [":hover", ":focus", "::placeholder", "::selection", ":-webkit-autofill", ":disabled", ":focus::placeholder", "::-ms-clear"];
  var DEFAULT_METHOD_ORDER = ["card", "apple_pay", "google_pay", "link"];
  var uid = 0;

  function never(value) { return value === "never"; }
  function collects(options, key) {
    var billing = options.fields && options.fields.billingDetails;
    if (never(billing)) return false;
    var address = billing && billing.address;
    if (never(address)) return false;
    return !(address && never(address[key]));
  }
  function defaultBilling(options) {
    return (options.defaultValues && options.defaultValues.billingDetails) || {};
  }
  function defaultAddress(options) {
    return defaultBilling(options).address || {};
  }
  function countryOf(element) {
    var select = element.node && element.node.querySelector('[name="country"]');
    if (select && select.value) return select.value;
    if (element._remoteValues && element._remoteValues.country) return element._remoteValues.country;
    return defaultAddress(element.options || {}).country || "US";
  }
  function offeredMethods(element, runtimeConfig) {
    if (element.type !== "payment") return ["card"];
    var walletsCfg = (runtimeConfig && runtimeConfig.wallets) || {};
    var optsWallets = (element.options && element.options.wallets) || {};
    var list = ["card"];
    if (walletsCfg.applePay && optsWallets.applePay !== "never") list.push("apple_pay");
    if (walletsCfg.googlePay && optsWallets.googlePay !== "never") list.push("google_pay");
    if (walletsCfg.link && optsWallets.link !== "never") list.push("link");
    var order = element.options && element.options.paymentMethodOrder;
    if (Array.isArray(order) && order.length > 0) {
      list.sort(function (a, b) {
        var ia = order.indexOf(a);
        var ib = order.indexOf(b);
        if (ia === -1 && ib === -1) return DEFAULT_METHOD_ORDER.indexOf(a) - DEFAULT_METHOD_ORDER.indexOf(b);
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      });
    }
    return list;
  }
  function fieldNames(element) {
    var options = element.options || {};
    if (SPLIT[element.type]) return [SPLIT[element.type]];
    if (element.type === "payment") {
      var names = ["card", "exp", "cvc"];
      if (collects(options, "country")) names.push("country");
      if (collects(options, "postalCode") && POSTAL_PLACEHOLDERS[countryOf(element)]) names.push("zip");
      return names;
    }
    if (element.type !== "card") return [];
    return options.hidePostalCode ? ["card", "exp", "cvc"] : ["card", "exp", "cvc", "zip"];
  }
  function contextOf(element) {
    return { brand: brandOf(element.value("card")), country: element.type === "payment" ? countryOf(element) : undefined };
  }
  function validateField(element, name) {
    if (name === "country") return null;
    return localizeError(MBCard.validate(name, element.value(name), contextOf(element)), localeOf(element));
  }
  function validateLinkEmail(email, locale, runtimeConfig) {
    var value = String(email || "").trim();
    if (!value) {
      if (runtimeConfig && runtimeConfig.linkOutcome === "approve") return null;
      return cardError("incomplete_email", "Your email address is incomplete.", locale);
    }
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value)) {
      return cardError("invalid_email", "Your email address is invalid.", locale);
    }
    return null;
  }
  function stateOf(element, runtimeConfig) {
    if (element.type === "payment" && (element.selectedMethod === "apple_pay" || element.selectedMethod === "google_pay")) {
      return {
        complete: true,
        empty: false,
        elementType: "payment",
        collapsed: false,
        value: { type: element.selectedMethod },
      };
    }
    if (element.type === "payment" && element.selectedMethod === "link") {
      var email = element.linkEmailValue();
      var linkErr = validateLinkEmail(email, localeOf(element), runtimeConfig);
      var ev = {
        complete: !linkErr,
        empty: !email,
        elementType: "payment",
        collapsed: false,
        value: { type: "link" },
      };
      if (linkErr) ev.error = linkErr;
      return ev;
    }
    var names = fieldNames(element).filter(function (name) { return name !== "country"; });
    var empty = names.every(function (name) { return String(element.value(name) || "") === ""; });
    var error = null;
    for (var index = 0; index < names.length && !error; index += 1) error = validateField(element, names[index]);
    var event = { complete: !error, empty: empty, elementType: element.type };
    if (error) event.error = error;
    if (element.type === "card" || element.type === "cardNumber") event.brand = brandOf(element.value("card"));
    if (element.type === "payment") { event.collapsed = false; event.value = { type: "card" }; }
    return event;
  }
  function cardValidationOf(element) {
    var card = element.card();
    var values = {
      card: card.number,
      exp: String(card.exp_month || "").padStart(2, "0") + "/" + String(card.exp_year || "").slice(-2),
      cvc: card.cvc,
    };
    var locale = localeOf(element);
    var names = ["card", "exp", "cvc"];
    for (var index = 0; index < names.length; index += 1) {
      var error = localizeError(MBCard.validate(names[index], values[names[index]], { brand: brandOf(card.number) }), locale);
      if (error) return error;
    }
    return null;
  }

  function make(tag, className, attributes) {
    var node = document.createElement(tag);
    if (className) node.setAttribute("class", className);
    Object.keys(attributes || {}).forEach(function (key) { node.setAttribute(key, attributes[key]); });
    return node;
  }
  function classes(node, list) { node.setAttribute("class", list.filter(Boolean).join(" ")); }
  function kebab(key) { return key.replace(/[A-Z]/g, function (letter) { return "-" + letter.toLowerCase(); }); }
  function clean(value) { return String(value).replace(/[;{}<>]/g, ""); }
  function declarations(style, skip) {
    return Object.keys(style || {}).filter(function (key) {
      return style[key] !== null && typeof style[key] !== "object" && key.charAt(0) !== ":" && (!skip || skip.indexOf(key) === -1);
    }).map(function (key) {
      return (key === "fontSmoothing" ? "-webkit-font-smoothing" : kebab(key)) + ":" + clean(style[key]);
    }).join(";");
  }
  function cardStyleCss(style) {
    var css = "";
    var scopes = { base: "%S", complete: "%S.mbs--complete", empty: "%S.mbs--empty", invalid: "%S .mbs-Field--invalid" };
    ["base", "complete", "empty", "invalid"].forEach(function (variant) {
      var rules = style && style[variant];
      if (!rules || typeof rules !== "object") return;
      var scope = scopes[variant];
      var input = scope + " input.mbs-Input";
      var inputBody = declarations(rules, ["iconColor", "padding", "backgroundColor"]);
      if (variant === "base") {
        var rootBody = declarations(rules, ["iconColor"]);
        if (rootBody) css += "%S{" + rootBody + "}";
      }
      if (inputBody) css += input + "{" + inputBody + "}";
      if (rules.iconColor) {
        css += (variant === "invalid" ? "%S .mbs-Icon--invalid" : scope + " .mbs-Icon:not(.mbs-Icon--invalid)") + "{color:" + clean(rules.iconColor) + "}";
      }
      CARD_PSEUDO.forEach(function (pseudo) {
        var nested = rules[pseudo];
        if (!nested || typeof nested !== "object") return;
        var body = declarations(nested, ["iconColor"]);
        if (!body) return;
        var selector = pseudo === ":hover" ? "%S:hover" + scope.slice(2) + " input.mbs-Input" : input + pseudo;
        css += selector + "{" + body + "}";
      });
    });
    return css;
  }
  function appearanceCss(appearance) {
    appearance = appearance || {};
    var theme = THEMES[appearance.theme] || THEMES.stripe;
    var variables = Object.assign({}, theme.variables, appearance.variables || {});
    var css = PAYMENT_CSS + "%S{" + Object.keys(variables).filter(function (key) {
      return /^[A-Za-z0-9]+$/.test(key) && variables[key] !== null && typeof variables[key] !== "object";
    }).map(function (key) { return "--" + key + ":" + clean(variables[key]); }).join(";") + "}" + theme.css;
    var rules = appearance.rules || {};
    Object.keys(rules).forEach(function (selector) {
      var body = declarations(rules[selector]);
      if (!body) return;
      css += selector.split(",").map(function (part) {
        return "%S " + part.trim().replace(/\\.([A-Z][A-Za-z]*)/g, ".mb-$1");
      }).join(",") + "{" + body + "}";
    });
    return css;
  }
  function fontCss(fonts) {
    var imports = "";
    var faces = "";
    (fonts || []).forEach(function (font) {
      if (!font) return;
      if (font.cssSrc) imports += "@import url(" + JSON.stringify(String(font.cssSrc)) + ");";
      else if (font.family && font.src) {
        faces += "@font-face{font-family:" + JSON.stringify(clean(font.family)) + ";src:" + clean(font.src) +
          ";font-weight:" + clean(font.weight || "normal") + ";font-style:" + clean(font.style || "normal") +
          ";font-display:" + clean(font.display || "swap") + (font.unicodeRange ? ";unicode-range:" + clean(font.unicodeRange) : "") + "}";
      }
    });
    return imports + faces;
  }
  function paymentLayout(names, condensed) {
    var has = function (name) { return names.indexOf(name) !== -1; };
    var layout = { card: ["mbs-Span", "mbs-tl", "mbs-tr"], exp: ["mbs-Row2", "mbs-bl"], cvc: ["mbs-Row2", "mbs-Col2", "mbs-br"] };
    if (condensed) {
      layout.country = ["mbs-Span", "mbs-tl", "mbs-tr"].concat(has("zip") ? [] : ["mbs-bl", "mbs-br"]);
      layout.zip = ["mbs-Span", "mbs-bl", "mbs-br"].concat(has("country") ? ["mbs-Row2"] : ["mbs-tl", "mbs-tr"]);
    } else {
      layout.country = has("zip") ? [] : ["mbs-Span"];
      layout.zip = has("country") ? [] : ["mbs-Span"];
    }
    return layout;
  }
  function placeholderFor(element, mode, name) {
    var p = stringsFor(localeOf(element)).placeholders;
    if (name === "card") return mode === "card" ? p.cardElement : p.cardPayment;
    if (name === "exp") return p.exp;
    if (name === "cvc") return p.cvc;
    if (name === "zip") return mode === "payment" ? (POSTAL_PLACEHOLDERS[countryOf(element)] || "12345") : p.zipCard;
    return "";
  }
  function postalLabelFor(element) {
    var labels = stringsFor(localeOf(element)).labels;
    return countryOf(element) === "US" ? labels.zip : labels.postalCode;
  }
  function methodLabelFor(element, method) {
    var labels = stringsFor(localeOf(element)).labels;
    if (method === "apple_pay") return labels.methodApplePay;
    if (method === "google_pay") return labels.methodGooglePay;
    if (method === "link") return labels.methodLink;
    return labels.methodCard;
  }

  function buildElementDOM(el, root, runtimeConfig) {
    var self = el;
    el.fields = {};
    el.touched = {};
    el.revealed = false;
    el.selectedMethod = "card";
    el.methodTabs = {};
    el.groupHeadings = {};
    el.cardGroups = [];
    el.walletPanel = null;
    el.linkPanel = null;
    el.linkEmailInput = null;
    el.linkCodeInput = null;
    el.linkErrorNode = null;
    el.sheetNode = null;
    el.styleNode = make("style");
    root.appendChild(el.styleNode);
    if (el.type === "payment") el.buildPayment(root, runtimeConfig);
    else el.buildCard(root);
    var order = (el.type === "payment" ? ["card", "exp", "cvc", "country", "zip"] : ["card", "exp", "cvc", "zip"])
      .filter(function (name) { return self.fields[name]; })
      .map(function (name) { return { name: name, input: self.fields[name].input }; });
    MBCard.wire(order, { context: function () { return contextOf(self); } });
    order.forEach(function (field) {
      var input = field.input;
      input.addEventListener("input", function () {
        self.paint();
        self.emit("change", stateOf(self, self._runtimeConfig()));
      });
      input.addEventListener("focus", function (event) { self.handleFocus(input, event); });
      input.addEventListener("blur", function (event) { self.handleBlur(input, event); });
    });
    if (el.linkEmailInput) {
      el.linkEmailInput.addEventListener("input", function () {
        self.paint();
        self.emit("change", stateOf(self, self._runtimeConfig()));
      });
      el.linkEmailInput.addEventListener("focus", function (event) { self.handleFocus(el.linkEmailInput, event); });
      el.linkEmailInput.addEventListener("blur", function (event) { self.handleBlur(el.linkEmailInput, event); });
    }
    if (el.linkCodeInput) {
      el.linkCodeInput.addEventListener("focus", function (event) { self.handleFocus(el.linkCodeInput, event); });
      el.linkCodeInput.addEventListener("blur", function (event) { self.handleBlur(el.linkCodeInput, event); });
    }
    el.restyle();
  }
`

const ELEMENT_METHODS_JS = `
  Element.prototype.input = function (name, placeholder, className, id) {
    var spec = FIELDS[name];
    var strings = stringsFor(localeOf(this));
    var input = make(name === "country" ? "select" : "input", className);
    input.name = name;
    input.setAttribute("data-testid", spec.testId);
    input.setAttribute("autocomplete", spec.autocomplete);
    if (id) input.setAttribute("id", id);
    else input.setAttribute("aria-label", strings.aria[name] || name);
    if (name === "country") {
      var selected = defaultAddress(this.options).country || "US";
      var list = COUNTRIES.some(function (entry) { return entry[0] === selected; }) ? COUNTRIES : COUNTRIES.concat([[selected, selected]]);
      list.forEach(function (entry) {
        var option = make("option");
        option.value = entry[0];
        option.textContent = entry[1];
        if (entry[0] === selected) option.selected = true;
        input.appendChild(option);
      });
      input.value = selected;
    } else {
      input.setAttribute("type", "text");
      input.setAttribute("inputmode", spec.inputmode);
      input.setAttribute("maxlength", String(spec.maxlength));
      input.setAttribute("spellcheck", "false");
      input.setAttribute("autocorrect", "off");
      input.placeholder = placeholder;
    }
    if (this.options.disabled) input.disabled = true;
    if (this.options.readOnly) input.readOnly = true;
    return input;
  };
  Element.prototype.buildCard = function (root) {
    var self = this;
    var split = !!SPLIT[this.type];
    var showIcon = this.type === "card" ? !this.options.hideIcon : this.type === "cardNumber" && !!this.options.showIcon;
    if (showIcon) {
      this.icon = make("span", "mbs-Icon", { "aria-hidden": "true" });
      root.appendChild(this.icon);
    }
    fieldNames(this).forEach(function (name) {
      var base = "mbs-Field mbs-Field--" + name;
      var wrap = make("span", base);
      var placeholder = split && self.options.placeholder !== undefined ? self.options.placeholder : placeholderFor(self, split ? "split" : "card", name);
      var input = self.input(name, placeholder, "mbs-Input");
      wrap.appendChild(input);
      root.appendChild(wrap);
      self.fields[name] = { wrap: wrap, input: input, base: base };
    });
    var preset = this.options.value && this.options.value.postalCode;
    if (preset && this.fields.zip) this.fields.zip.input.value = String(preset);
  };
  Element.prototype.buildPayment = function (root, runtimeConfig) {
    var self = this;
    var strings = stringsFor(localeOf(this));
    var body = make("div", "mbs-Body");
    this.body = body;
    this.groupErrors = {};
    var methods = offeredMethods(this, runtimeConfig);
    this.offeredMethodsList = methods;
    this.selectedMethod = methods.indexOf("card") !== -1 ? "card" : methods[0];
    if (methods.length > 1) {
      var tabs = make("div", "mbs-Tabs", { "data-testid": "stripe-mock-method-tabs", role: "tablist" });
      methods.forEach(function (method) {
        var btn = make("button", "mbs-Tab" + (method === self.selectedMethod ? " mbs-Tab--active" : ""), {
          type: "button",
          role: "tab",
          "data-testid": "stripe-mock-method-" + method,
          "data-payment-method": method,
          "aria-selected": method === self.selectedMethod ? "true" : "false",
        });
        btn.textContent = methodLabelFor(self, method);
        btn.addEventListener("click", function () { self.selectMethod(method); });
        tabs.appendChild(btn);
        self.methodTabs[method] = btn;
      });
      body.appendChild(tabs);
    }
    [["card", "cardGroup", ["card", "exp", "cvc"]], ["billing", "billingGroup", ["country", "zip"]]].forEach(function (section) {
      var names = section[2].filter(function (name) {
        return section[0] === "card" || collects(self.options, name === "zip" ? "postalCode" : "country");
      });
      if (!names.length) return;
      var group = make("div", "mbs-Group");
      var heading = make("div", "mb-Label mbs-GroupLabel", { "aria-hidden": "true" });
      heading.textContent = strings.labels[section[1]];
      self.groupHeadings[section[0]] = heading;
      var grid = make("div", "mbs-Grid");
      names.forEach(function (name) { grid.appendChild(self.paymentField(name, section[0])); });
      var groupError = make("div", "mb-Error mbs-GroupError", { role: "alert" });
      self.groupErrors[section[0]] = groupError;
      group.appendChild(heading);
      group.appendChild(grid);
      group.appendChild(groupError);
      body.appendChild(group);
      self.cardGroups.push(group);
    });
    if (methods.indexOf("apple_pay") !== -1 || methods.indexOf("google_pay") !== -1) {
      var walletPanel = make("div", "mbs-WalletPanel mbs-hidden", { "data-testid": "stripe-mock-wallet-panel" });
      body.appendChild(walletPanel);
      this.walletPanel = walletPanel;
    }
    if (methods.indexOf("link") !== -1) {
      var linkPanel = make("div", "mbs-Group mbs-hidden", { "data-testid": "stripe-mock-link-panel" });
      var emailId = "mbs-" + this.uid + "-link-email";
      var emailWrap = make("div", "mbs-Field");
      var emailLabel = make("label", "mb-Label", { for: emailId });
      emailLabel.textContent = strings.labels.linkEmail;
      var emailInput = make("input", "mb-Input", {
        type: "email",
        id: emailId,
        "data-testid": "stripe-mock-link-email",
        autocomplete: "email",
      });
      emailInput.name = "link_email";
      emailInput.placeholder = strings.placeholders.linkEmail;
      var initialEmail = defaultBilling(this.options).email || (runtimeConfig && runtimeConfig.linkEmail) || "";
      if (initialEmail) emailInput.value = String(initialEmail);
      var linkErr = make("div", "mb-Error mbs-hidden", { role: "alert", "data-testid": "stripe-mock-link-error" });
      emailWrap.appendChild(emailLabel);
      emailWrap.appendChild(emailInput);
      emailWrap.appendChild(linkErr);
      var codeId = "mbs-" + this.uid + "-link-code";
      var codeWrap = make("div", "mbs-Field");
      var codeLabel = make("label", "mb-Label", { for: codeId });
      codeLabel.textContent = strings.labels.linkCode;
      var codeInput = make("input", "mb-Input", {
        type: "text",
        id: codeId,
        "data-testid": "stripe-mock-link-code",
        inputmode: "numeric",
        maxlength: "6",
        autocomplete: "one-time-code",
      });
      codeInput.name = "link_code";
      codeInput.placeholder = strings.placeholders.linkCode;
      codeWrap.appendChild(codeLabel);
      codeWrap.appendChild(codeInput);
      linkPanel.appendChild(emailWrap);
      linkPanel.appendChild(codeWrap);
      body.appendChild(linkPanel);
      this.linkPanel = linkPanel;
      this.linkEmailLabel = emailLabel;
      this.linkCodeLabel = codeLabel;
      this.linkEmailInput = emailInput;
      this.linkCodeInput = codeInput;
      this.linkErrorNode = linkErr;
    }
    root.appendChild(body);
    var preset = defaultAddress(this.options).postal_code;
    if (preset && this.fields.zip) this.fields.zip.input.value = String(preset);
  };
  Element.prototype.selectMethod = function (method) {
    if (this.offeredMethodsList && this.offeredMethodsList.indexOf(method) === -1) return;
    this.selectedMethod = method;
    this.clearSheet();
    this.paint();
    this.emit("change", stateOf(this, this._runtimeConfig()));
  };
  Element.prototype.clearSheet = function () {
    if (this.sheetNode && this.sheetNode.parentNode) this.sheetNode.parentNode.removeChild(this.sheetNode);
    this.sheetNode = null;
  };
  Element.prototype.openWalletSheet = function (walletType) {
    var self = this;
    var cfg = this._runtimeConfig();
    if (cfg && cfg.walletOutcome && cfg.walletOutcome !== "interactive") {
      return Promise.resolve({ action: cfg.walletOutcome });
    }
    return new Promise(function (resolve) {
      self.clearSheet();
      var strings = stringsFor(localeOf(self));
      var sheet = make("div", "mbs-Sheet", {
        "data-testid": "stripe-mock-wallet-sheet",
        "data-wallet-type": walletType,
        role: "dialog",
      });
      var title = make("div", "mbs-SheetTitle");
      title.textContent = walletType === "apple_pay" ? strings.wallet.sheetTitleApplePay : strings.wallet.sheetTitleGooglePay;
      var actions = make("div", "mbs-SheetActions");
      var done = function (action) {
        self.clearSheet();
        resolve({ action: action });
      };
      var approve = make("button", "mbs-SheetBtn mbs-SheetBtn--primary", { type: "button", "data-testid": "stripe-mock-wallet-approve" });
      approve.textContent = strings.wallet.approve;
      approve.addEventListener("click", function () { done("approve"); });
      var cancel = make("button", "mbs-SheetBtn", { type: "button", "data-testid": "stripe-mock-wallet-cancel" });
      cancel.textContent = strings.wallet.cancel;
      cancel.addEventListener("click", function () { done("cancel"); });
      var decline = make("button", "mbs-SheetBtn mbs-SheetBtn--danger", { type: "button", "data-testid": "stripe-mock-wallet-decline" });
      decline.textContent = strings.wallet.decline;
      decline.addEventListener("click", function () { done("decline"); });
      actions.appendChild(approve);
      actions.appendChild(cancel);
      actions.appendChild(decline);
      sheet.appendChild(title);
      sheet.appendChild(actions);
      (self.body || self.node).appendChild(sheet);
      self.sheetNode = sheet;
      if (self._notifyResize) self._notifyResize();
    });
  };
  Element.prototype.openLinkSheet = function () {
    var self = this;
    var cfg = this._runtimeConfig();
    var email = this.linkEmailValue() || (cfg && cfg.linkEmail) || "link@example.com";
    if (cfg && cfg.linkOutcome && cfg.linkOutcome !== "interactive") {
      return Promise.resolve({ action: cfg.linkOutcome, email: email });
    }
    return new Promise(function (resolve) {
      self.clearSheet();
      var strings = stringsFor(localeOf(self));
      var sheet = make("div", "mbs-Sheet", {
        "data-testid": "stripe-mock-link-sheet",
        role: "dialog",
      });
      var title = make("div", "mbs-SheetTitle");
      title.textContent = strings.wallet.sheetTitleLink;
      var actions = make("div", "mbs-SheetActions");
      var done = function (action) {
        var currentEmail = self.linkEmailValue() || (cfg && cfg.linkEmail) || "link@example.com";
        self.clearSheet();
        resolve({ action: action, email: currentEmail });
      };
      var approve = make("button", "mbs-SheetBtn mbs-SheetBtn--primary", { type: "button", "data-testid": "stripe-mock-link-approve" });
      approve.textContent = strings.wallet.approve;
      approve.addEventListener("click", function () { done("approve"); });
      var cancel = make("button", "mbs-SheetBtn", { type: "button", "data-testid": "stripe-mock-link-cancel" });
      cancel.textContent = strings.wallet.cancel;
      cancel.addEventListener("click", function () { done("cancel"); });
      var otpFail = make("button", "mbs-SheetBtn mbs-SheetBtn--danger", { type: "button", "data-testid": "stripe-mock-link-otp-fail" });
      otpFail.textContent = strings.wallet.otpFail;
      otpFail.addEventListener("click", function () { done("otp_failed"); });
      actions.appendChild(approve);
      actions.appendChild(cancel);
      actions.appendChild(otpFail);
      sheet.appendChild(title);
      sheet.appendChild(actions);
      (self.body || self.node).appendChild(sheet);
      self.sheetNode = sheet;
      if (self._notifyResize) self._notifyResize();
    });
  };
  Element.prototype.linkEmailValue = function () {
    if (this.linkEmailInput) return String(this.linkEmailInput.value || "").trim();
    if (this._remoteLinkEmail) return String(this._remoteLinkEmail).trim();
    var cfg = this._runtimeConfig();
    return String(defaultBilling(this.options).email || (cfg && cfg.linkEmail) || "").trim();
  };
  Element.prototype.paymentField = function (name, section) {
    var id = "mbs-" + this.uid + "-" + name;
    var strings = stringsFor(localeOf(this));
    var wrap = make("div", "mbs-Field");
    var label = make("label", "mb-Label", { for: id });
    label.textContent = name === "zip" ? postalLabelFor(this) : strings.labels[name];
    var control = make("div", "mbs-Control");
    var input = this.input(name, placeholderFor(this, "payment", name), "mb-Input", id);
    control.appendChild(input);
    var icons = null;
    if (name === "card" || name === "cvc") {
      icons = make("span", "mbs-Icons", { "aria-hidden": "true" });
      control.appendChild(icons);
    }
    var error = make("div", "mb-Error mbs-hidden", { role: "alert" });
    wrap.appendChild(label);
    wrap.appendChild(control);
    wrap.appendChild(error);
    this.fields[name] = { wrap: wrap, input: input, label: label, control: control, icons: icons, error: error, section: section };
    return wrap;
  };
  Element.prototype.relabel = function () {
    if (!this.node) return;
    var self = this;
    var strings = stringsFor(localeOf(this));
    var split = !!SPLIT[this.type];
    var mode = this.type === "payment" ? "payment" : split ? "split" : "card";
    Object.keys(this.fields).forEach(function (name) {
      var field = self.fields[name];
      if (field.label) field.label.textContent = name === "zip" ? postalLabelFor(self) : strings.labels[name];
      else field.input.setAttribute("aria-label", strings.aria[name] || name);
      if (name !== "country" && !(split && self.options.placeholder !== undefined)) {
        field.input.placeholder = placeholderFor(self, mode, name);
      }
    });
    if (this.groupHeadings) {
      if (this.groupHeadings.card) this.groupHeadings.card.textContent = strings.labels.cardGroup;
      if (this.groupHeadings.billing) this.groupHeadings.billing.textContent = strings.labels.billingGroup;
    }
    if (this.methodTabs) {
      Object.keys(this.methodTabs).forEach(function (method) {
        self.methodTabs[method].textContent = methodLabelFor(self, method);
      });
    }
    if (this.linkEmailLabel) this.linkEmailLabel.textContent = strings.labels.linkEmail;
    if (this.linkCodeLabel) this.linkCodeLabel.textContent = strings.labels.linkCode;
    if (this.linkEmailInput) this.linkEmailInput.placeholder = strings.placeholders.linkEmail;
    if (this.linkCodeInput) this.linkCodeInput.placeholder = strings.placeholders.linkCode;
  };
  Element.prototype.restyle = function () {
    if (!this.styleNode) return;
    var css = this.type === "payment" ? appearanceCss(this.config.appearance) : CARD_CSS + cardStyleCss(this.options.style);
    this.styleNode.textContent = (fontCss(this.config.fonts) + css).split("%S").join(this.scope);
  };
  Element.prototype.visibleError = function (name) {
    var error = validateField(this, name);
    if (!error) return null;
    if (this.revealed) return error;
    var value = String(this.value(name) || "");
    if (!value) return null;
    if (error.code.indexOf("incomplete") !== 0) return error;
    return this.touched[name] && this.focused !== name ? error : null;
  };
  Element.prototype.setIcons = function (node, keys) {
    var key = keys.join(",");
    if (!node || (node.getAttribute && node.getAttribute("data-icons") === key)) return;
    node.setAttribute("data-icons", key);
    node.innerHTML = keys.map(function (name) { return "<span class=\\"mbs-Icon-in\\">" + (ICONS[name] || ICONS.unknown) + "</span>"; }).join("");
  };
  Element.prototype.paint = function () {
    if (!this.node) return;
    var self = this;
    var payment = this.type === "payment";
    var appearance = this.config.appearance || {};
    var floating = appearance.labels === "floating";
    var condensed = appearance.inputs === "condensed";
    var strings = stringsFor(localeOf(this));
    var names = fieldNames(this);
    var state = stateOf(this, this._runtimeConfig());
    var layout = payment ? paymentLayout(names, condensed) : {};
    var groupErrors = {};
    var invalid = false;
    var brand = brandOf(this.value("card"));
    var isCardSelected = !payment || this.selectedMethod === "card";
    if (payment && this.methodTabs) {
      Object.keys(this.methodTabs).forEach(function (method) {
        var active = method === self.selectedMethod;
        classes(self.methodTabs[method], ["mbs-Tab", active && "mbs-Tab--active"]);
        self.methodTabs[method].setAttribute("aria-selected", active ? "true" : "false");
      });
    }
    if (payment && this.cardGroups) {
      this.cardGroups.forEach(function (group) {
        classes(group, ["mbs-Group", !isCardSelected && "mbs-hidden"]);
      });
    }
    if (payment && this.walletPanel) {
      var isWallet = this.selectedMethod === "apple_pay" || this.selectedMethod === "google_pay";
      classes(this.walletPanel, ["mbs-WalletPanel", !isWallet && "mbs-hidden"]);
      if (isWallet) {
        this.walletPanel.textContent = this.selectedMethod === "apple_pay" ? strings.wallet.applePayReady : strings.wallet.googlePayReady;
      }
    }
    if (payment && this.linkPanel) {
      var isLink = this.selectedMethod === "link";
      classes(this.linkPanel, ["mbs-Group", !isLink && "mbs-hidden"]);
      if (isLink && this.linkErrorNode) {
        var linkErr = this.revealed ? validateLinkEmail(this.linkEmailValue(), localeOf(this), this._runtimeConfig()) : null;
        if (linkErr) invalid = true;
        this.linkErrorNode.textContent = linkErr ? linkErr.message : "";
        classes(this.linkErrorNode, ["mb-Error", !linkErr && "mbs-hidden"]);
      }
    }
    Object.keys(this.fields).forEach(function (name) {
      var field = self.fields[name];
      var active = isCardSelected && names.indexOf(name) !== -1;
      var error = active ? self.visibleError(name) : null;
      var value = String(field.input.value || "");
      if (error) invalid = true;
      field.input.setAttribute("aria-invalid", error ? "true" : "false");
      if (!payment) {
        classes(field.wrap, [field.base, error && "mbs-Field--invalid"]);
        return;
      }
      classes(field.wrap, ["mbs-Field mbs-Field--" + name].concat(layout[name] || [], [!active && "mbs-hidden"]));
      classes(field.input, ["mb-Input", !value && "mb-Input--empty", error && "mb-Input--invalid"]);
      classes(field.label, ["mb-Label", floating && (value || self.focused === name || name === "country" ? "mb-Label--floating" : "mb-Label--resting")]);
      field.error.textContent = error ? error.message : "";
      classes(field.error, ["mb-Error", !error && "mbs-hidden"]);
      if (error && !groupErrors[field.section]) groupErrors[field.section] = error.message;
    });
    if (payment) {
      Object.keys(this.groupErrors).forEach(function (section) {
        var node = self.groupErrors[section];
        node.textContent = groupErrors[section] || "";
        classes(node, ["mb-Error mbs-GroupError", groupErrors[section] && "mbs-shown"]);
      });
      if (this.fields.zip) {
        this.fields.zip.label.textContent = postalLabelFor(this);
        var ph = placeholderFor(this, "payment", "zip");
        if (this.fields.zip.input.placeholder !== ph) this.fields.zip.input.placeholder = ph;
      }
      if (this.fields.card) {
        var keys = brand === "unknown" ? ["visa", "mastercard", "amex", "discover"] : [brand];
        this.setIcons(this.fields.card.icons, keys);
        classes(this.fields.card.control, ["mbs-Control", "mbs-Icons--" + (keys.length > 1 ? 4 : 1)]);
      }
      if (this.fields.cvc) {
        this.setIcons(this.fields.cvc.icons, [brand === "amex" ? "cvcAmex" : "cvc"]);
        classes(this.fields.cvc.control, ["mbs-Control", "mbs-Icons--1"]);
      }
      classes(this.body, ["mbs-Body", floating && "mbs-Floating", condensed && "mbs-Condensed"]);
    }
    if (this.icon) {
      var numberInvalid = this.fields.card && this.visibleError("card");
      var icon = numberInvalid ? "error" : this.focused === "cvc" ? (brand === "amex" ? "cvcAmex" : "cvc") : brand;
      this.setIcons(this.icon, [icon]);
      classes(this.icon, ["mbs-Icon", icon === "error" && "mbs-Icon--invalid"]);
    }
    classes(this.node, ["mbs", payment ? "mbs--payment" : "mbs--card", SPLIT[this.type] && "mbs--split", state.complete && "mbs--complete", state.empty && "mbs--empty", this.focused && "mbs--focus", invalid && "mbs--invalid"]);
    this.paintHost(state, invalid);
    if (this._notifyResize) this._notifyResize();
  };
  Element.prototype.paintHost = function (state, invalid) {
    var list = this.host && this.host.classList;
    if (!list || this.type === "payment") return;
    var names = Object.assign({}, HOST_CLASSES, this.options.classes || {});
    var on = { base: true, complete: state && state.complete, empty: state && state.empty, focus: !!this.focused, invalid: invalid, webkitAutofill: false };
    Object.keys(names).forEach(function (key) {
      String(names[key] || "").split(/\\s+/).filter(Boolean).forEach(function (name) {
        if (state && on[key]) list.add(name);
        else list.remove(name);
      });
    });
  };
  function inside(element, event) {
    var other = event && event.relatedTarget;
    return !!(other && element.node && element.node.contains && element.node.contains(other));
  }
  Element.prototype.handleFocus = function (input, event) {
    this.focused = input.name;
    this.paint();
    if (!inside(this, event)) this.emit("focus", { elementType: this.type });
  };
  Element.prototype.handleBlur = function (input, event) {
    if (this.focused === input.name) this.focused = null;
    if (String(input.value || "") !== "") this.touched[input.name] = true;
    this.paint();
    if (!inside(this, event)) this.emit("blur", { elementType: this.type });
  };
  Element.prototype.reveal = function () {
    if (!this.node) return null;
    var self = this;
    this.revealed = true;
    this.paint();
    var state = stateOf(this, this._runtimeConfig());
    if (!state.error) return null;
    if (this.type === "payment" && this.selectedMethod === "link") {
      if (this.linkEmailInput && this.linkEmailInput.focus) this.linkEmailInput.focus();
      return state.error;
    }
    var first = fieldNames(this).filter(function (name) { return validateField(self, name); })[0];
    var field = first && this.fields[first];
    if (field && field.input.focus) field.input.focus();
    return state.error;
  };
  Element.prototype.value = function (name) {
    if (this.frameNode) {
      if (this._remoteValues && this._remoteValues[name] !== undefined) return this._remoteValues[name];
      for (var i = 0; i < this.group.length; i += 1) {
        var sib = this.group[i];
        if (sib !== this && sib._remoteValues && sib._remoteValues[name] !== undefined) return sib._remoteValues[name];
      }
      return "";
    }
    var input = this.node && this.node.querySelector('[name="' + name + '"]');
    if (input) return input.value;
    for (var index = 0; index < this.group.length; index += 1) {
      var sibling = this.group[index];
      var siblingInput = sibling !== this && sibling.node && sibling.node.querySelector('[name="' + name + '"]');
      if (siblingInput) return siblingInput.value;
    }
    return "";
  };
  Element.prototype.card = function () {
    var exp = String(this.value("exp") || "").split("/");
    var year = Number(exp[1] || "0");
    return {
      number: digits(this.value("card")),
      exp_month: Number(exp[0] || "0"),
      exp_year: year < 100 ? 2000 + year : year,
      cvc: digits(this.value("cvc")),
    };
  };
  Element.prototype.billing = function () {
    if (this.type !== "payment") return undefined;
    if (!this.node && !this.frameNode) return undefined;
    var address = {};
    if (collects(this.options, "country")) address.country = countryOf(this);
    if (fieldNames(this).indexOf("zip") !== -1) address.postal_code = String(this.value("zip") || "").trim();
    return Object.keys(address).length ? { address: address } : undefined;
  };
  Element.prototype.validation = function () {
    return this.frameNode && this._remoteState ? this._remoteState : stateOf(this, this._runtimeConfig());
  };
  Element.prototype.on = function (name, handler) { (this.handlers[name] = this.handlers[name] || []).push(handler); return this; };
  Element.prototype.off = function (name, handler) { this.handlers[name] = (this.handlers[name] || []).filter(function (h) { return h !== handler; }); return this; };
  Element.prototype.once = function (name, handler) { var self = this; var wrapped = function (e) { self.off(name, wrapped); handler(e); }; return this.on(name, wrapped); };
  Element.prototype.emit = function (name, event) { (this.handlers[name] || []).forEach(function (h) { h(event); }); };
`

/**
 * Self-contained HTML page served at `GET /c/elements/frame` when Stripe.js iframe mode is on.
 * Mounts one Element inside its own cross-origin document and bridges events/RPC over `postMessage`.
 */
export const elementsFramePage = (): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stripe Element</title>
<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  "use strict";
  var params = new URLSearchParams(window.location.search);
  var frameId = params.get("id") || "";
  var runtimeConfig = ${JSON.stringify(defaultStripeJsConfig())};
  ${ELEMENT_ENGINE_JS}

  function Element(type, options, group, config) {
    this.type = type;
    this.options = options || {};
    this.group = group || [];
    this.config = config || {};
    this.node = null;
    this.host = null;
    this.handlers = {};
    this.fields = {};
    this.touched = {};
    this.revealed = false;
    this.focused = null;
    this.selectedMethod = "card";
  }
  Element.prototype._runtimeConfig = function () { return runtimeConfig; };
  ${ELEMENT_METHODS_JS}

  var activeElement = null;
  function post(type, extra) {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage(Object.assign({ __emulatesStripe: true, id: frameId, type: type }, extra || {}), "*");
  }
  function snapshotValues(el) {
    var out = {};
    ["card", "exp", "cvc", "country", "zip"].forEach(function (name) {
      var input = el.node && el.node.querySelector('[name="' + name + '"]');
      if (input) out[name] = input.value;
    });
    return out;
  }
  function notifyResize() {
    var h = Math.max(document.documentElement.scrollHeight || 0, document.body.scrollHeight || 0, 24);
    post("resize", { height: h });
  }

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.__emulatesStripe !== true || data.id !== frameId) return;
    if (data.type === "init") {
      var payload = data.payload || {};
      runtimeConfig = payload.runtimeConfig || runtimeConfig;
      var root = document.getElementById("root");
      root.innerHTML = "";
      uid += 1;
      var el = new Element(payload.type || "card", payload.options || {}, [], payload.config || {});
      el.uid = uid;
      el.scope = '.mbs[data-mbs="' + uid + '"]';
      el._notifyResize = notifyResize;
      var container = make("div", "mbs", { "data-testid": "stripe-mock-element", "data-element-type": el.type, "data-mbs": String(uid) });
      el.node = container;
      el.host = root;
      buildElementDOM(el, container, runtimeConfig);
      root.appendChild(container);
      el.on("change", function (ev) {
        post("change", {
          event: ev,
          state: ev,
          values: snapshotValues(el),
          selectedMethod: el.selectedMethod,
          linkEmail: el.linkEmailValue(),
        });
      });
      el.on("focus", function (ev) { post("focus", { event: ev }); });
      el.on("blur", function (ev) { post("blur", { event: ev }); });
      el.paint();
      activeElement = el;
      notifyResize();
      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(notifyResize).observe(container);
      }
      post("ready", {
        event: { elementType: el.type },
        state: stateOf(el, runtimeConfig),
        values: snapshotValues(el),
        selectedMethod: el.selectedMethod,
        linkEmail: el.linkEmailValue(),
      });
      return;
    }
    if (!activeElement) return;
    if (data.type === "update") {
      if (data.options) activeElement.options = Object.assign(activeElement.options, data.options);
      if (data.config) activeElement.config = Object.assign(activeElement.config, data.config);
      if (data.runtimeConfig) runtimeConfig = data.runtimeConfig;
      Object.keys(activeElement.fields).forEach(function (name) {
        var input = activeElement.fields[name].input;
        input.disabled = !!activeElement.options.disabled;
        input.readOnly = !!activeElement.options.readOnly;
        if (SPLIT[activeElement.type] && data.options && data.options.placeholder !== undefined) {
          input.placeholder = data.options.placeholder;
        }
      });
      activeElement.relabel();
      activeElement.restyle();
      activeElement.paint();
      var st = stateOf(activeElement, runtimeConfig);
      post("change", {
        event: st,
        state: st,
        values: snapshotValues(activeElement),
        selectedMethod: activeElement.selectedMethod,
        linkEmail: activeElement.linkEmailValue(),
      });
    } else if (data.type === "focus") {
      var firstInput = activeElement.node && activeElement.node.querySelector("input");
      if (firstInput) firstInput.focus();
    } else if (data.type === "blur") {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    } else if (data.type === "clear") {
      if (activeElement.node) activeElement.node.querySelectorAll("input").forEach(function (i) { i.value = ""; });
      activeElement.touched = {};
      activeElement.revealed = false;
      activeElement.paint();
      var cleared = stateOf(activeElement, runtimeConfig);
      post("change", {
        event: cleared,
        state: cleared,
        values: snapshotValues(activeElement),
        selectedMethod: activeElement.selectedMethod,
        linkEmail: activeElement.linkEmailValue(),
      });
    } else if (data.type === "reveal") {
      var err = activeElement.reveal();
      notifyResize();
      post("response", {
        reqId: data.reqId,
        result: {
          error: err,
          card: activeElement.card(),
          billing: activeElement.billing(),
          selectedMethod: activeElement.selectedMethod,
          linkEmail: activeElement.linkEmailValue(),
          values: snapshotValues(activeElement),
        },
      });
    } else if (data.type === "walletSheet") {
      activeElement.openWalletSheet(data.walletType).then(function (res) {
        notifyResize();
        post("response", { reqId: data.reqId, result: res });
      });
    } else if (data.type === "linkSheet") {
      activeElement.openLinkSheet().then(function (res) {
        notifyResize();
        post("response", { reqId: data.reqId, result: res });
      });
    }
  });

  post("boot");
})();
</script>
</body>
</html>`

/**
 * A Stripe.js stand-in served at `GET /v3`, `GET /v3/`, and `GET /{train}/stripe.js` in place of
 * https://js.stripe.com/v3. Exposes `Stripe(publishableKey, options?)` with `elements()`,
 * Payment Element (card, Apple Pay, Google Pay, Link, locales, Appearance API), card Elements,
 * optional cross-origin iframe mode, and `confirmPayment`, `confirmSetup`, `confirmCardPayment`,
 * `confirmCardSetup`, `retrievePaymentIntent`, `retrieveSetupIntent`, `createPaymentMethod`,
 * `createToken`, `handleCardAction`, and `paymentRequest`.
 */
export const stripeJs = (base: string, options: StripeJsServeOptions = {}): string => {
  const initialConfig = options.config ?? defaultStripeJsConfig()
  const defaultFrameOrigin = options.frameOrigin ?? initialConfig.frameOrigin ?? base
  const framePath = options.framePath ?? "/c/elements/frame"
  return `/* emulates Stripe.js stand-in */
(function () {
  "use strict";
  var BASE = ${JSON.stringify(base)};
  var INITIAL_CONFIG = ${JSON.stringify(initialConfig)};
  var DEFAULT_FRAME_ORIGIN = ${JSON.stringify(defaultFrameOrigin)};
  var FRAME_PATH = ${JSON.stringify(framePath)};
  function cloneConfig(cfg) {
    return {
      wallets: {
        applePay: !!(cfg && cfg.wallets && cfg.wallets.applePay),
        googlePay: !!(cfg && cfg.wallets && cfg.wallets.googlePay),
        link: !!(cfg && cfg.wallets && cfg.wallets.link),
      },
      walletOutcome: (cfg && cfg.walletOutcome) || "interactive",
      walletDeclineCard: (cfg && cfg.walletDeclineCard) || null,
      linkOutcome: (cfg && cfg.linkOutcome) || "interactive",
      linkEmail: (cfg && cfg.linkEmail) || null,
      iframe: !!(cfg && cfg.iframe),
      frameOrigin: (cfg && cfg.frameOrigin) || null,
    };
  }
  var RUNTIME_CONFIG = cloneConfig(INITIAL_CONFIG);

  function encode(value, prefix, out) {
    if (value === undefined || value === null) return out;
    if (typeof value === "object" && !Array.isArray(value)) {
      Object.keys(value).forEach(function (key) {
        encode(value[key], prefix ? prefix + "[" + key + "]" : key, out);
      });
    } else if (Array.isArray(value)) {
      value.forEach(function (item, index) { encode(item, prefix + "[" + index + "]", out); });
    } else {
      out.push(encodeURIComponent(prefix) + "=" + encodeURIComponent(String(value)));
    }
    return out;
  }
  function call(method, path, key, params) {
    var body = params ? encode(params, "", []).join("&") : undefined;
    var url = BASE + path + (method === "GET" && body ? "?" + body : "");
    return fetch(url, {
      method: method,
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/x-www-form-urlencoded" },
      body: method === "GET" ? undefined : body,
    }).then(function (response) { return response.json(); });
  }
  function idOf(secret) { return String(secret || "").split("_secret_")[0]; }
  ${ELEMENT_ENGINE_JS}

  var rpcSeq = 0;

  function Element(type, options, group, config) {
    this.type = type;
    this.options = options || {};
    this.group = group;
    this.config = config || {};
    this.node = null;
    this.frameNode = null;
    this.frameId = null;
    this.frameReady = false;
    this._frameListener = null;
    this._pendingRpc = {};
    this._remoteState = null;
    this._remoteValues = null;
    this._remoteLinkEmail = null;
    this.host = null;
    this.handlers = {};
    this.fields = {};
    this.touched = {};
    this.revealed = false;
    this.focused = null;
    this.selectedMethod = "card";
  }
  Element.prototype._runtimeConfig = function () { return RUNTIME_CONFIG; };
  ${ELEMENT_METHODS_JS}

  Element.prototype._postToFrame = function (msg) {
    if (!this.frameNode || !this.frameNode.contentWindow) return;
    this.frameNode.contentWindow.postMessage(Object.assign({ __emulatesStripe: true, id: this.frameId }, msg), "*");
  };
  Element.prototype._rpcFrame = function (type, extra) {
    var self = this;
    rpcSeq += 1;
    var reqId = "rpc_" + rpcSeq;
    return new Promise(function (resolve) {
      self._pendingRpc[reqId] = resolve;
      self._postToFrame(Object.assign({ type: type, reqId: reqId }, extra || {}));
    });
  };
  Element.prototype._mountIframe = function (host) {
    var self = this;
    uid += 1;
    this.uid = uid;
    this.frameId = "mbs_frame_" + uid;
    this.frameReady = false;
    this.host = host;
    this._remoteState = null;
    this._remoteValues = {};
    var origin = (RUNTIME_CONFIG.frameOrigin || DEFAULT_FRAME_ORIGIN || BASE).replace(/\\/$/, "");
    var src = origin + FRAME_PATH + "?id=" + encodeURIComponent(this.frameId) + "&type=" + encodeURIComponent(this.type);
    var iframe = make("iframe", "mbs-Frame", {
      "data-testid": "stripe-mock-frame",
      "data-element-type": this.type,
      name: "__privateStripeFrame" + uid,
      title: "Secure payment input frame",
      src: src,
      frameborder: "0",
      allowtransparency: "true",
      scrolling: "no",
      allow: "payment *",
    });
    if (iframe.style) {
      iframe.style.border = "0";
      iframe.style.margin = "0";
      iframe.style.padding = "0";
      iframe.style.width = "100%";
      iframe.style.display = "block";
      iframe.style.minHeight = this.type === "payment" ? "180px" : "24px";
      iframe.style.overflow = "hidden";
    }
    this.frameNode = iframe;
    var onMessage = function (event) {
      var data = event && event.data;
      if (!data || data.__emulatesStripe !== true || data.id !== self.frameId) return;
      if (iframe.contentWindow && event.source && event.source !== iframe.contentWindow) return;
      if (data.type === "boot") {
        self._postToFrame({
          type: "init",
          payload: {
            type: self.type,
            options: self.options,
            config: self.config,
            runtimeConfig: RUNTIME_CONFIG,
          },
        });
      } else if (data.type === "ready") {
        self.frameReady = true;
        self._remoteState = data.state || null;
        self._remoteValues = data.values || {};
        if (data.selectedMethod) self.selectedMethod = data.selectedMethod;
        if (data.linkEmail !== undefined) self._remoteLinkEmail = data.linkEmail;
        self.paintHost(self._remoteState, !!(self._remoteState && self._remoteState.error));
        self.emit("ready", data.event || { elementType: self.type });
      } else if (data.type === "resize") {
        if (iframe.style && typeof data.height === "number") iframe.style.height = data.height + "px";
      } else if (data.type === "change") {
        self._remoteState = data.state || data.event || null;
        if (data.values) self._remoteValues = data.values;
        if (data.selectedMethod) self.selectedMethod = data.selectedMethod;
        if (data.linkEmail !== undefined) self._remoteLinkEmail = data.linkEmail;
        self.paintHost(self._remoteState, !!(self._remoteState && self._remoteState.error));
        self.emit("change", data.event || data.state);
      } else if (data.type === "focus") {
        self.focused = "frame";
        self.paintHost(self._remoteState || { complete: false, empty: true }, false);
        self.emit("focus", data.event || { elementType: self.type });
      } else if (data.type === "blur") {
        self.focused = null;
        self.paintHost(self._remoteState || { complete: false, empty: true }, !!(self._remoteState && self._remoteState.error));
        self.emit("blur", data.event || { elementType: self.type });
      } else if (data.type === "response" && data.reqId && self._pendingRpc[data.reqId]) {
        var resolver = self._pendingRpc[data.reqId];
        delete self._pendingRpc[data.reqId];
        resolver(data.result);
      }
    };
    this._frameListener = onMessage;
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("message", onMessage);
    }
    iframe.addEventListener("error", function () {
      self.emit("loaderror", {
        elementType: self.type,
        error: { type: "api_connection_error", message: "Failed to load Stripe Element frame." },
      });
    });
    host.appendChild(iframe);
    return this;
  };
  Element.prototype.mount = function (target) {
    var host = typeof target === "string" ? document.querySelector(target) : target;
    if (!host) throw new Error("emulates Stripe.js: mount target not found");
    if (this.node || this.frameNode) this.unmount();
    if (RUNTIME_CONFIG.iframe) return this._mountIframe(host);
    var self = this;
    uid += 1;
    this.uid = uid;
    this.scope = '.mbs[data-mbs="' + uid + '"]';
    var root = make("div", "mbs", { "data-testid": "stripe-mock-element", "data-element-type": this.type, "data-mbs": String(uid) });
    this.node = root;
    this.host = host;
    buildElementDOM(this, root, RUNTIME_CONFIG);
    host.appendChild(root);
    this.paint();
    setTimeout(function () { self.emit("ready", { elementType: self.type }); }, 0);
    return this;
  };
  Element.prototype.revealAsync = function () {
    var self = this;
    if (this.frameNode) {
      return this._rpcFrame("reveal").then(function (res) {
        if (res && res.values) self._remoteValues = res.values;
        if (res && res.selectedMethod) self.selectedMethod = res.selectedMethod;
        if (res && res.linkEmail !== undefined) self._remoteLinkEmail = res.linkEmail;
        return res ? res.error : null;
      });
    }
    return Promise.resolve(this.reveal());
  };
  Element.prototype.openWalletSheetAsync = function (walletType) {
    if (RUNTIME_CONFIG.walletOutcome && RUNTIME_CONFIG.walletOutcome !== "interactive") {
      return Promise.resolve({ action: RUNTIME_CONFIG.walletOutcome });
    }
    if (this.frameNode) return this._rpcFrame("walletSheet", { walletType: walletType });
    return this.openWalletSheet(walletType);
  };
  Element.prototype.openLinkSheetAsync = function () {
    var email = this.linkEmailValue() || RUNTIME_CONFIG.linkEmail || "link@example.com";
    if (RUNTIME_CONFIG.linkOutcome && RUNTIME_CONFIG.linkOutcome !== "interactive") {
      return Promise.resolve({ action: RUNTIME_CONFIG.linkOutcome, email: email });
    }
    if (this.frameNode) return this._rpcFrame("linkSheet");
    return this.openLinkSheet();
  };
  Element.prototype.update = function (options) {
    this.options = Object.assign(this.options, options || {});
    if (this.frameNode) {
      this._postToFrame({ type: "update", options: options || {}, config: this.config, runtimeConfig: RUNTIME_CONFIG });
      return;
    }
    if (!this.node) return;
    var self = this;
    Object.keys(this.fields).forEach(function (name) {
      var input = self.fields[name].input;
      input.disabled = !!self.options.disabled;
      input.readOnly = !!self.options.readOnly;
      if (SPLIT[self.type] && options && options.placeholder !== undefined) input.placeholder = options.placeholder;
    });
    this.relabel();
    this.restyle();
    this.paint();
    this.emit("change", stateOf(this, RUNTIME_CONFIG));
  };
  Element.prototype.focus = function () {
    if (this.frameNode) { this._postToFrame({ type: "focus" }); return; }
    var input = this.node && this.node.querySelector("input");
    if (input) input.focus();
  };
  Element.prototype.blur = function () {
    if (this.frameNode) { this._postToFrame({ type: "blur" }); return; }
    var self = this;
    var active = typeof document !== "undefined" && document.activeElement;
    var input = Object.keys(this.fields).map(function (name) { return self.fields[name].input; }).filter(function (i) { return i === active; })[0] || (this.node && this.node.querySelector("input"));
    if (input && input.blur) input.blur();
  };
  Element.prototype.clear = function () {
    if (this.frameNode) { this._postToFrame({ type: "clear" }); return; }
    if (this.node) this.node.querySelectorAll("input").forEach(function (i) { i.value = ""; });
    this.touched = {};
    this.revealed = false;
    this.paint();
    this.emit("change", stateOf(this, RUNTIME_CONFIG));
  };
  Element.prototype.collapse = function () {};
  Element.prototype.unmount = function () {
    if (this._frameListener && typeof window !== "undefined" && window.removeEventListener) {
      window.removeEventListener("message", this._frameListener);
    }
    this._frameListener = null;
    if (this.frameNode && this.frameNode.parentNode) this.frameNode.parentNode.removeChild(this.frameNode);
    this.frameNode = null;
    this.frameId = null;
    this.frameReady = false;
    if (this.node && this.node.parentNode) this.node.parentNode.removeChild(this.node);
    this.paintHost(null, false);
    this.node = null;
    this.focused = null;
  };
  Element.prototype.destroy = Element.prototype.unmount;

  function Stripe(publishableKey, options) {
    if (!(this instanceof Stripe)) return new Stripe(publishableKey, options);
    this.key = publishableKey;
    this.options = options || {};
  }
  Stripe.prototype.elements = function (options) {
    var created = [];
    var clientSecret = options && options.clientSecret;
    var config = {
      appearance: options && options.appearance,
      fonts: options && options.fonts,
      locale: options && options.locale !== undefined ? options.locale : this.options.locale,
    };
    return {
      _clientSecret: clientSecret,
      _elements: created,
      create: function (type, opts) { var element = new Element(type, opts, created, config); created.push(element); return element; },
      getElement: function (type) {
        var elementType = type && type.__elementType ? type.__elementType : type;
        return created.filter(function (e) { return e.type === elementType || (e.type === "payment" && type && type.type === "payment"); })[0] || null;
      },
      submit: function () {
        var payment = created.filter(function (e) { return e.type === "payment" && (e.node || e.frameNode); })[0];
        if (!payment) return Promise.resolve({});
        return payment.revealAsync().then(function (error) { return error ? { error: error } : {}; });
      },
      update: function (o) {
        if (!o) return;
        if (o.clientSecret) clientSecret = o.clientSecret;
        if (o.appearance) config.appearance = o.appearance;
        if (o.fonts) config.fonts = o.fonts;
        if (o.locale !== undefined) config.locale = o.locale;
        if (o.appearance || o.fonts || o.locale !== undefined) {
          created.forEach(function (e) {
            if (e.frameNode) e._postToFrame({ type: "update", config: config, runtimeConfig: RUNTIME_CONFIG });
            else { e.relabel(); e.restyle(); e.paint(); }
          });
        }
      },
      fetchUpdates: function () { return Promise.resolve({}); },
    };
  };
  function cardData(element) {
    var card = element ? element.card() : { number: "4242424242424242", exp_month: 12, exp_year: 2034, cvc: "123" };
    var data = { type: "card", card: card };
    var billing = element && typeof element.billing === "function" ? element.billing() : undefined;
    if (billing) data.billing_details = billing;
    return data;
  }
  var CARD_TOKENS = {
    "4242424242424242": "tok_visa",
    "4000056655665556": "tok_visa_debit",
    "5555555555554444": "tok_mastercard",
    "378282246310005": "tok_amex",
    "6011111111111117": "tok_discover",
    "4000000000000002": "tok_chargeDeclined",
    "4000000000009995": "tok_chargeDeclinedInsufficientFunds",
    "4000000000000069": "tok_chargeDeclinedExpiredCard",
    "4000000000000127": "tok_chargeDeclinedIncorrectCvc",
    "4000000000000119": "tok_chargeDeclinedProcessingError",
    "4000000000009987": "tok_visa_chargeDeclinedLostCard",
    "4000000000009979": "tok_visa_chargeDeclinedStolenCard",
    "4000000000006975": "tok_visa_chargeDeclinedVelocityLimitExceeded",
    "4100000000000019": "tok_visa_chargeDeclinedFraudulent",
    "4000000000000341": "tok_chargeCustomerFail",
    "4000002500003155": "tok_emulates_card_3155",
    "4000002760003184": "tok_threeDSecureRequired",
    "4000000000003220": "tok_emulates_card_3220",
    "4000000000000259": "tok_createDispute",
    "4000051230000072": "tok_hsa",
  };
  Stripe.prototype.createToken = function (element) {
    var validation = element && typeof element.validation === "function" ? cardValidationOf(element) : null;
    if (validation) return Promise.resolve({ error: validation });
    if (!element) {
      return Promise.resolve({ error: cardError("incomplete_number", "Your card number is incomplete.", resolveLocale(this.options.locale)) });
    }
    var card = element && typeof element.card === "function" ? element.card() : null;
    var number = card && String(card.number || "").replace(/[\\s-]/g, "");
    var token = number && CARD_TOKENS[number];
    if (!token) {
      return Promise.resolve({ error: { type: "card_error", code: "incorrect_number", message: "Your card number is incorrect." } });
    }
    return Promise.resolve({
      token: {
        id: token,
        object: "token",
        type: "card",
        card: {
          object: "card",
          brand: token === "tok_mastercard" ? "Mastercard" : token === "tok_amex" ? "American Express" : token === "tok_discover" ? "Discover" : "Visa",
          last4: number.slice(-4),
          exp_month: card.exp_month,
          exp_year: card.exp_year,
        },
      },
    });
  };
  Stripe.prototype._finish = function (kind, clientSecret, result, options) {
    if (result && result.error) return Promise.resolve({ error: result.error });
    var authenticate = result && result.status === "requires_action"
      ? call("POST", "/c/3ds/" + result.id + "/authenticate", this.key, { client_secret: clientSecret })
      : Promise.resolve(result);
    return authenticate.then(function (intent) {
      if (intent && intent.error) return { error: intent.error };
      var out = {};
      out[kind === "payment_intent" ? "paymentIntent" : "setupIntent"] = intent;
      var failed = intent.status !== "succeeded" && intent.status !== "processing" && intent.status !== "requires_capture";
      if (failed && intent.last_payment_error) return { error: intent.last_payment_error };
      if (failed && intent.last_setup_error) return { error: intent.last_setup_error };
      var returnUrl = options && options.returnUrl;
      if (returnUrl && options.redirect !== "if_required") {
        var sep = returnUrl.indexOf("?") === -1 ? "?" : "&";
        window.location.assign(returnUrl + sep + kind + "=" + encodeURIComponent(intent.id) + "&" + kind + "_client_secret=" + encodeURIComponent(clientSecret) + "&redirect_status=" + (failed ? "failed" : "succeeded"));
      }
      return out;
    });
  };
  Stripe.prototype._confirm = function (kind, clientSecret, paymentMethod, extra, options) {
    var self = this;
    var params = Object.assign({ client_secret: clientSecret }, extra || {});
    if (typeof paymentMethod === "string") params.payment_method = paymentMethod;
    else if (paymentMethod) params.payment_method_data = paymentMethod;
    var path = kind === "payment_intent" ? "/v1/payment_intents/" : "/v1/setup_intents/";
    return call("POST", path + idOf(clientSecret) + "/confirm", this.key, params).then(function (result) {
      return self._finish(kind, clientSecret, result, options);
    });
  };
  function paymentElementOf(elements) {
    if (!elements || !elements._elements) return null;
    return elements._elements.filter(function (e) { return e.type === "payment" || e.type === "card"; })[0] || null;
  }
  Stripe.prototype._confirmFromElements = function (kind, args) {
    var self = this;
    var mounted = paymentElementOf(args.elements);
    var secret = args.clientSecret || (args.elements && args.elements._clientSecret);
    var confirmParams = args.confirmParams || {};
    var extra = confirmParams.return_url ? { return_url: confirmParams.return_url } : {};
    var finishOpts = { returnUrl: confirmParams.return_url, redirect: args.redirect };
    var revealPromise = mounted && mounted.type === "payment" ? mounted.revealAsync() : Promise.resolve(null);
    return revealPromise.then(function (invalid) {
      if (invalid) return { error: invalid };
      if (confirmParams.payment_method) {
        return self._confirm(kind, secret, confirmParams.payment_method, extra, finishOpts);
      }
      if (mounted && mounted.type === "payment" && (mounted.selectedMethod === "apple_pay" || mounted.selectedMethod === "google_pay")) {
        var walletType = mounted.selectedMethod;
        return mounted.openWalletSheetAsync(walletType).then(function (res) {
          var action = res && res.action;
          if (action === "cancel") {
            return { error: cardError("wallet_canceled", "Payment was canceled.", localeOf(mounted)) };
          }
          var cardNumber = action === "decline"
            ? (RUNTIME_CONFIG.walletDeclineCard || "4000000000000002")
            : "4242424242424242";
          return self._confirm(kind, secret, {
            type: "card",
            card: { number: cardNumber, exp_month: 12, exp_year: 2034, cvc: "123", wallet: { type: walletType } },
          }, extra, finishOpts);
        });
      }
      if (mounted && mounted.type === "payment" && mounted.selectedMethod === "link") {
        return mounted.openLinkSheetAsync().then(function (res) {
          var action = res && res.action;
          if (action === "cancel") {
            return { error: cardError("link_canceled", "Link checkout was canceled.", localeOf(mounted)) };
          }
          if (action === "otp_failed") {
            return { error: cardError("link_otp_failed", "The verification code you entered is incorrect.", localeOf(mounted)) };
          }
          var email = (res && res.email) || mounted.linkEmailValue() || RUNTIME_CONFIG.linkEmail || "link@example.com";
          return self._confirm(kind, secret, {
            type: "link",
            billing_details: { email: email },
          }, extra, finishOpts);
        });
      }
      return self._confirm(kind, secret, cardData(mounted), extra, finishOpts);
    });
  };
  Stripe.prototype.confirmPayment = function (args) {
    return this._confirmFromElements("payment_intent", args || {});
  };
  Stripe.prototype.confirmSetup = function (args) {
    return this._confirmFromElements("setup_intent", args || {});
  };
  function cardMethod(data) {
    var method = data && data.payment_method;
    if (typeof method === "string") return method;
    if (method && method.card && typeof method.card.card === "function") return cardData(method.card);
    return cardData(null);
  }
  Stripe.prototype.confirmCardPayment = function (clientSecret, data) {
    return this._confirm("payment_intent", clientSecret, cardMethod(data), data && data.return_url ? { return_url: data.return_url } : {}, { redirect: "if_required" });
  };
  Stripe.prototype.confirmCardSetup = function (clientSecret, data) {
    return this._confirm("setup_intent", clientSecret, cardMethod(data), {}, { redirect: "if_required" });
  };
  Stripe.prototype.handleCardAction = function (clientSecret) {
    var self = this;
    return call("GET", "/v1/payment_intents/" + idOf(clientSecret), this.key, { client_secret: clientSecret }).then(function (intent) {
      return self._finish("payment_intent", clientSecret, intent, { redirect: "if_required" });
    });
  };
  Stripe.prototype.retrievePaymentIntent = function (clientSecret) {
    return call("GET", "/v1/payment_intents/" + idOf(clientSecret), this.key, { client_secret: clientSecret }).then(function (intent) {
      return intent.error ? { error: intent.error } : { paymentIntent: intent };
    });
  };
  Stripe.prototype.retrieveSetupIntent = function (clientSecret) {
    return call("GET", "/v1/setup_intents/" + idOf(clientSecret), this.key, { client_secret: clientSecret }).then(function (intent) {
      return intent.error ? { error: intent.error } : { setupIntent: intent };
    });
  };
  Stripe.prototype.createPaymentMethod = function (args) {
    var element = args && (args.card || paymentElementOf(args.elements));
    if (element && element.type === "payment" && element.selectedMethod === "link") {
      var email = element.linkEmailValue() || RUNTIME_CONFIG.linkEmail || "link@example.com";
      return call("POST", "/v1/payment_methods", this.key, {
        type: "link",
        billing_details: Object.assign({ email: email }, (args && args.billing_details) || {}),
      }).then(function (method) { return method.error ? { error: method.error } : { paymentMethod: method }; });
    }
    var card = element && typeof element.card === "function" ? element.card() : { number: "4242424242424242" };
    return call("POST", "/v1/payment_methods", this.key, { type: "card", card: card, billing_details: (args && args.billing_details) || undefined }).then(function (method) {
      return method.error ? { error: method.error } : { paymentMethod: method };
    });
  };
  Stripe.prototype.paymentRequest = function () {
    return {
      canMakePayment: function () {
        var w = RUNTIME_CONFIG.wallets;
        if (!w.applePay && !w.googlePay && !w.link) return Promise.resolve(null);
        return Promise.resolve({ applePay: !!w.applePay, googlePay: !!w.googlePay, link: !!w.link });
      },
      on: function () {},
      show: function () {},
      update: function () {},
    };
  };
  Stripe.__emulates = {
    getConfig: function () { return cloneConfig(RUNTIME_CONFIG); },
    setWallets: function (patch) {
      if (!patch) return cloneConfig(RUNTIME_CONFIG);
      if (patch.applePay !== undefined) RUNTIME_CONFIG.wallets.applePay = !!patch.applePay;
      if (patch.googlePay !== undefined) RUNTIME_CONFIG.wallets.googlePay = !!patch.googlePay;
      if (patch.link !== undefined) RUNTIME_CONFIG.wallets.link = !!patch.link;
      return cloneConfig(RUNTIME_CONFIG);
    },
    setWalletOutcome: function (outcome, opts) {
      if (outcome) RUNTIME_CONFIG.walletOutcome = outcome;
      if (opts && opts.card !== undefined) RUNTIME_CONFIG.walletDeclineCard = opts.card;
      return cloneConfig(RUNTIME_CONFIG);
    },
    setLinkOutcome: function (outcome, opts) {
      if (outcome) RUNTIME_CONFIG.linkOutcome = outcome;
      if (opts && opts.email !== undefined) RUNTIME_CONFIG.linkEmail = opts.email;
      return cloneConfig(RUNTIME_CONFIG);
    },
    setIframeMode: function (enabled, origin) {
      RUNTIME_CONFIG.iframe = !!enabled;
      if (origin !== undefined) RUNTIME_CONFIG.frameOrigin = origin;
      return cloneConfig(RUNTIME_CONFIG);
    },
    reset: function () {
      RUNTIME_CONFIG = cloneConfig(INITIAL_CONFIG);
      return cloneConfig(RUNTIME_CONFIG);
    },
  };
  Stripe.version = 3;
  window.Stripe = Stripe;
})();
`
}
