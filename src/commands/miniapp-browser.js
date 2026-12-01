// What every page gets when it is served by `tgpilot miniapp dev`. It stands
// in for telegram-web-app.js: a signed initData, the bottom buttons with
// somewhere on screen to live, and Serverless.call aimed at this machine
// instead of the cloud.

export function browserScript(initData) {
  const boot = JSON.stringify({ initData: String(initData) }).replace(/</g, '\\u003c');

  return `(function () {
  var boot = ${boot};

  var PARAMS = {
    text: 'text',
    color: 'color',
    textColor: 'text_color',
    isVisible: 'is_visible',
    isActive: 'is_active',
    isProgressVisible: 'is_progress_visible',
    hasShineEffect: 'has_shine_effect'
  };

  var mainButton;
  var secondaryButton;
  var backButton;
  var bar = null;
  var renderQueued = false;
  var eventHandlers = {};

  function urlDecode(value) {
    return decodeURIComponent(String(value).split('+').join(' '));
  }

  function parseInitData(text) {
    var fields = {};
    String(text).split('&').forEach(function (pair) {
      if (!pair) return;
      var eq = pair.indexOf('=');
      var key = eq < 0 ? pair : pair.slice(0, eq);
      var value = eq < 0 ? '' : pair.slice(eq + 1);
      try {
        fields[urlDecode(key)] = urlDecode(value);
      } catch (err) {
        console.warn('[tgpilot] ignoring a malformed init data field', key);
      }
    });
    if (fields.user) {
      try {
        fields.user = JSON.parse(fields.user);
      } catch (err) {
        console.warn('[tgpilot] init data carried an unreadable user');
      }
    }
    return fields;
  }

  function onEvent(name, callback) {
    if (typeof callback !== 'function') return;
    (eventHandlers[name] || (eventHandlers[name] = [])).push(callback);
  }

  function offEvent(name, callback) {
    var list = eventHandlers[name];
    if (!list) return;
    eventHandlers[name] = list.filter(function (handler) { return handler !== callback; });
  }

  function fireEvent(name, payload) {
    (eventHandlers[name] || []).slice().forEach(function (handler) {
      try {
        handler(payload);
      } catch (err) {
        console.error(err);
      }
    });
  }

  function makeButton(cfg) {
    var st = {
      type: cfg.type,
      text: cfg.text,
      color: cfg.color,
      textColor: cfg.textColor,
      isVisible: false,
      isActive: true,
      isProgressVisible: false,
      hasShineEffect: false
    };
    var handlers = [];

    var button = {
      setParams: function (params) {
        if (!params || typeof params !== 'object') return button;
        if (params.text !== undefined) st.text = String(params.text);
        if (params.color !== undefined) st.color = params.color || '';
        if (params.text_color !== undefined) st.textColor = params.text_color || '';
        if (params.is_visible !== undefined) st.isVisible = !!params.is_visible;
        if (params.is_active !== undefined) st.isActive = !!params.is_active;
        if (params.is_progress_visible !== undefined) st.isProgressVisible = !!params.is_progress_visible;
        if (params.has_shine_effect !== undefined) st.hasShineEffect = !!params.has_shine_effect;
        render();
        return button;
      },
      setText: function (text) { return button.setParams({ text: text }); },
      show: function () { return button.setParams({ is_visible: true }); },
      hide: function () { return button.setParams({ is_visible: false }); },
      enable: function () { return button.setParams({ is_active: true }); },
      disable: function () { return button.setParams({ is_active: false }); },
      showProgress: function (leaveActive) {
        st.isActive = !!leaveActive;
        st.isProgressVisible = true;
        render();
        return button;
      },
      hideProgress: function () {
        if (!st.isActive) st.isActive = true;
        st.isProgressVisible = false;
        render();
        return button;
      },
      onClick: function (callback) {
        if (typeof callback === 'function') handlers.push(callback);
        return button;
      },
      offClick: function (callback) {
        handlers = handlers.filter(function (handler) { return handler !== callback; });
        return button;
      }
    };

    Object.keys(st).forEach(function (key) {
      var param = PARAMS[key];
      Object.defineProperty(button, key, {
        enumerable: true,
        get: function () { return st[key]; },
        set: param
          ? function (value) {
              var params = {};
              params[param] = value;
              button.setParams(params);
            }
          : undefined
      });
    });

    Object.defineProperty(button, '_fire', {
      value: function () {
        if (!st.isActive) return;
        handlers.slice().forEach(function (handler) {
          try {
            handler();
          } catch (err) {
            console.error(err);
          }
        });
      }
    });

    return button;
  }

  function makeControl(button, label, compact) {
    var el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.style.cssText = (compact ? 'flex:0 0 44px;' : 'flex:1;') +
      'min-height:44px;border:0;border-radius:8px;padding:0 16px;font-size:15px;font-weight:600;' +
      'box-sizing:border-box;cursor:' + (button.isActive ? 'pointer' : 'default') + ';' +
      'background:' + (button.color || '#2481cc') + ';color:' + (button.textColor || '#ffffff') + ';' +
      'opacity:' + (button.isActive ? '1' : '0.6') + ';';
    el.addEventListener('click', function () { button._fire(); });
    return el;
  }

  function render() {
    if (!document.body) {
      if (!renderQueued) {
        renderQueued = true;
        document.addEventListener('DOMContentLoaded', function () {
          renderQueued = false;
          render();
        });
      }
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'tgpilot-dev-buttons';
      bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;' +
        'display:none;gap:8px;padding:8px 12px;box-sizing:border-box;' +
        'font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;';
      document.body.appendChild(bar);
    }

    while (bar.firstChild) bar.removeChild(bar.firstChild);

    var shown = 0;
    if (backButton && backButton.isVisible) {
      shown++;
      bar.appendChild(makeControl(backButton, '<', true));
    }
    [mainButton, secondaryButton].forEach(function (button) {
      if (!button || !button.isVisible || !button.text) return;
      shown++;
      bar.appendChild(makeControl(button, button.isProgressVisible ? '...' : button.text, false));
    });

    if (shown) {
      bar.style.display = 'flex';
      document.documentElement.style.paddingBottom = bar.offsetHeight + 'px';
    } else {
      bar.style.display = 'none';
      document.documentElement.style.paddingBottom = '';
    }
  }

  mainButton = makeButton({
    type: 'main',
    text: 'Continue',
    color: '#2481cc',
    textColor: '#ffffff'
  });
  secondaryButton = makeButton({
    type: 'secondary',
    text: 'Cancel',
    color: '#ffffff',
    textColor: '#2481cc'
  });
  backButton = makeButton({
    type: 'back',
    text: '',
    color: '#ffffff',
    textColor: '#2481cc'
  });

  var cloudStoragePrefix = 'tgpilot:cloudstorage:';

  var WebApp = {
    initData: boot.initData,
    initDataUnsafe: parseInitData(boot.initData),
    version: '8.0',
    platform: 'web',
    colorScheme: 'light',
    isExpanded: true,
    isActive: true,
    isClosable: false,
    isClosingConfirmationEnabled: false,
    headerColor: '#ffffff',
    backgroundColor: '#ffffff',
    themeParams: {
      bg_color: '#ffffff',
      secondary_bg_color: '#f0f0f3',
      text_color: '#000000',
      hint_color: '#8e8e93',
      link_color: '#2481cc',
      button_color: '#2481cc',
      button_text_color: '#ffffff',
      header_bg_color: '#ffffff',
      accent_text_color: '#2481cc',
      section_bg_color: '#ffffff',
      section_header_text_color: '#8e8e93',
      subtitle_text_color: '#8e8e93',
      destructive_text_color: '#ff3b30'
    },
    get viewportHeight() { return window.innerHeight; },
    get viewportStableHeight() { return window.innerHeight; },
    MainButton: mainButton,
    SecondaryButton: secondaryButton,
    BackButton: backButton,
    HapticFeedback: {
      impactOccurred: function () {},
      notificationOccurred: function () {},
      selectionChanged: function () {}
    },
    CloudStorage: {
      setItem: function (key, value, callback) {
        var err = null;
        try {
          window.localStorage.setItem(cloudStoragePrefix + key, String(value));
        } catch (e) {
          err = e;
        }
        if (callback) callback(err, !err);
      },
      getItem: function (key, callback) {
        var value = null;
        var err = null;
        try {
          value = window.localStorage.getItem(cloudStoragePrefix + key);
        } catch (e) {
          err = e;
        }
        if (callback) callback(err, value);
      },
      getItems: function (keys, callback) {
        var found = {};
        var err = null;
        try {
          (Array.isArray(keys) ? keys : []).forEach(function (key) {
            var value = window.localStorage.getItem(cloudStoragePrefix + key);
            if (value !== null) found[key] = value;
          });
        } catch (e) {
          err = e;
        }
        if (callback) callback(err, found);
      },
      removeItem: function (key, callback) {
        var err = null;
        try {
          window.localStorage.removeItem(cloudStoragePrefix + key);
        } catch (e) {
          err = e;
        }
        if (callback) callback(err, !err);
      },
      clear: function (callback) {
        var err = null;
        try {
          for (var i = window.localStorage.length - 1; i >= 0; i--) {
            var key = window.localStorage.key(i);
            if (key && key.indexOf(cloudStoragePrefix) === 0) window.localStorage.removeItem(key);
          }
        } catch (e) {
          err = e;
        }
        if (callback) callback(err, !err);
      }
    },
    Serverless: {
      call: function (name, input, callback) {
        if (typeof input === 'function' && callback === undefined) {
          callback = input;
          input = undefined;
        }
        if (typeof name !== 'string') throw new Error('WebAppServerlessEndpointInvalid');
        if (input === undefined) input = {};
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw new Error('WebAppServerlessInputInvalid');
        }
        if (callback !== undefined && typeof callback !== 'function') {
          throw new Error('WebAppServerlessCallbackInvalid');
        }

        fetch('/api/' + name, {
          method: 'POST',
          headers: {
            'Authorization': 'TMA ' + window.btoa(boot.initData),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(input),
          credentials: 'omit'
        }).then(function (response) {
          return response.text().then(function (text) {
            var data = null;
            try {
              data = JSON.parse(text);
            } catch (err) {
              data = null;
            }
            if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') {
              throw new Error('Unexpected response from endpoint ' + name + ' (HTTP ' + response.status + ')');
            }
            if (!data.ok) {
              var failure = new Error(data.description || 'Endpoint ' + name + ' failed (HTTP ' + response.status + ')');
              failure.name = 'ServerlessError';
              failure.status = data.error_code || response.status;
              failure.type = data.error_type || '';
              failure.parameters = data.parameters;
              throw failure;
            }
            return data.result;
          });
        }).then(function (result) {
          if (callback) callback(null, result);
        }, function (err) {
          if (callback) callback(err, null);
        });
      }
    },
    ready: function () {},
    expand: function () { WebApp.isExpanded = true; },
    close: function () {},
    openLink: function (url) { window.open(url, '_blank'); },
    openTelegramLink: function (url) { window.open(url, '_blank'); },
    switchInlineQuery: function () {},
    sendData: function () {
      console.info('[tgpilot] Telegram.WebApp.sendData has nowhere to go in the local dev server.');
    },
    setHeaderColor: function (color) { WebApp.headerColor = color; },
    setBackgroundColor: function (color) { WebApp.backgroundColor = color; },
    enableClosingConfirmation: function () { WebApp.isClosingConfirmationEnabled = true; },
    disableClosingConfirmation: function () { WebApp.isClosingConfirmationEnabled = false; },
    onEvent: onEvent,
    offEvent: offEvent
  };

  window.Telegram = window.Telegram || {};
  window.Telegram.WebApp = WebApp;

  // A page that loads telegram-web-app.js after this script would put its own
  // WebApp back, so the stand-in is claimed again once parsing is over.
  document.addEventListener('DOMContentLoaded', function () {
    window.Telegram = window.Telegram || {};
    window.Telegram.WebApp = WebApp;
  });

  window.addEventListener('resize', function () {
    fireEvent('viewportChanged', { is_state_stable: true, height: window.innerHeight });
  });

  if (typeof window.EventSource === 'function') {
    var source = new window.EventSource('/__tgpilot/hmr');
    source.onmessage = function () { window.location.reload(); };
    source.onerror = function () {};
  }
})();
`;
}
