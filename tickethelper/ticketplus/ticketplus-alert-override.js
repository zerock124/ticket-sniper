// ============================================================
//  ticketplus-alert-override.js — 在 main world 中覆寫 window.alert
//  宣告在 manifest.json 的 "world": "MAIN"，由瀏覽器直接注入，
//  不受頁面 CSP 限制，可攔截頁面 JS 與 console 發出的 alert()。
//
//  觸發時透過 CustomEvent '__ticketplus_alert' 橋接回 isolated world
//  （ticketplus-content.js 監聽此事件並寫入日誌）
//
//  注意：此檔案在 main world 執行，無法直接存取 chrome.storage API
//  因此無法檢查全域開關狀態，由 ticketplus-content.js 負責檢查
// ============================================================

// 保存原始的 alert 和 confirm 函數，以便在停用時可以恢復
const _originalAlert = window.alert;
const _originalConfirm = window.confirm;

window.alert = function (msg) {
    window.dispatchEvent(
        new CustomEvent("__ticketplus_alert", { detail: msg ?? "" })
    );
};

window.confirm = function (msg) {
    window.dispatchEvent(
        new CustomEvent("__ticketplus_confirm", { detail: msg ?? "" })
    );
    return true; // 自動回應 "確定"
};

// ============================================================
//  API 直送模式用：擷取頁面自己送出的 authorization 標頭
//  ticketplus-content.js 以 localStorage / sessionStorage 裡的登入 token 為主，
//  storage 找不到時才用這裡攔截到的值；兩者都有但會員 id 不同時不送單。
//  token 透過 CustomEvent '__ticketplus_token' 傳回 isolated world，
//  只存在記憶體，不寫日誌、不寫 storage。
//  只掛在最上層 frame；用閉包旗標與 WeakMap，不在 window / XHR 實例上留下可見屬性。
// ============================================================
(function hookTicketplusAuthorization() {
    if (window.top !== window) return;

    const hookedMarker = Symbol.for("tickethelper.ticketplusAuthHook");
    if (XMLHttpRequest.prototype.open[hookedMarker]) return;

    let lastToken = "";
    const xhrUrlMap = new WeakMap();

    function isTicketplusUrl(url) {
        if (!url) return false;
        try {
            const host = new URL(String(url), window.location.href).hostname;
            return host === "ticketplus.com.tw" || host.endsWith(".ticketplus.com.tw");
        } catch (_) {
            return false;
        }
    }

    function reportAuthorization(value) {
        const match = /^Bearer\s+(\S+)$/i.exec(String(value ?? "").trim());
        if (!match || match[1] === lastToken) return;
        lastToken = match[1];
        window.dispatchEvent(new CustomEvent("__ticketplus_token", { detail: lastToken }));
    }

    // content script 晚於頁面請求才掛上監聽時（例如擴充功能重新載入後由 popup 注入），
    // 可以主動要求重送最後一次擷取到的 token
    window.addEventListener("__ticketplus_token_request", () => {
        if (!lastToken) return;
        window.dispatchEvent(new CustomEvent("__ticketplus_token", { detail: lastToken }));
    });

    // axios（Vue 站台）走 XMLHttpRequest
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        try {
            xhrUrlMap.set(this, url);
        } catch (_) {
            // 擷取失敗不得影響頁面原本的請求
        }
        return originalOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.open[hookedMarker] = true;

    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        try {
            if (String(name).toLowerCase() === "authorization" && isTicketplusUrl(xhrUrlMap.get(this))) {
                reportAuthorization(value);
            }
        } catch (_) {
            // 擷取失敗不得影響頁面原本的請求
        }
        return originalSetRequestHeader.call(this, name, value);
    };

    // 保險起見也攔截 fetch
    const originalFetch = window.fetch;
    if (typeof originalFetch === "function") {
        window.fetch = function (input, init) {
            try {
                let url = "";
                if (typeof input === "string") url = input;
                else if (input instanceof Request) url = input.url;
                else if (input instanceof URL) url = input.href;

                if (isTicketplusUrl(url)) {
                    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
                    const authorization = headers.get("authorization");
                    if (authorization) reportAuthorization(authorization);
                }
            } catch (_) {
                // 擷取失敗不得影響頁面原本的請求
            }
            return originalFetch.apply(this, arguments);
        };
    }
})();
