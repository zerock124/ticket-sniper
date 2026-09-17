// ============================================================
// kham-content.js — 寬宏售票（kham.com.tw）／年代售票（ticket.com.tw）平台內容腳本
// ============================================================
// 本檔案是 D:\xinyu\ticketsystem\ticketsystem\chrome_tixcraft.py 中 kham 段
// （L8767-9647，dispatcher kham_main 在 L9649）的 JavaScript 移植版本。
//
// 移植原則：選擇器、判斷條件、執行順序一律比照 Python 原始碼，
// 每個函式上方標註對應的 Python 函式與行號，方便日後比對。
//
// 架構面沿用 ticketplus 模組（createContentController + alert override +
// background 重注入 + popup 面板 + 50ms 輪詢主迴圈 + 開賣排程）。
//
// 與 Python 的差異（已與使用者確認）：
// 1. 只支援 kham.com.tw 與 ticket.com.tw，不移植 udnfunlife 分支。
// 2. 不移植自動登入（kham_login / ticket_login），登入頁只處理對話框與驗證碼。
// 3. 驗證碼沿用 Tixcraft 模組的本機 OCR（background 代理 OCR_REQUEST），
//    取圖一律從頁面上的 #chk_pic（對應 Python 的 canvas 模式）。
// 4. kham_switch_to_auto_seat / ticket_switch_to_auto_seat 在 Python 中引用了
//    未定義的 form_verifyCode，實際行為是每輪都點擊；這裡改讀按鈕本身狀態。
// 5. 瀏覽器端每 50ms 跑一輪，點擊類動作加上冷卻時間，避免頁面跳轉前重複點擊。
//
// 流程（對應 kham_main）：
//   首頁                         → 移除 .popoutBG 廣告遮罩（有目標網址時跳轉）
//   UTK0201_ / UTK0201_040       → 按「立即購買」
//   UTK0201_00 / UTK0101_        → 自動選場次
//   UTK0204（performance+product）→ 自動配位、選區、張數、驗證碼、加入購物車
//   UTK0205（price_area）        → 張數、驗證碼、加入購物車
//   UTK1306（登入頁）            → 關閉對話框、填入驗證碼
//   UTK0206（購物車）            → 流程完成
// ============================================================

if (window.__khamLoaded) {
    console.log("[tickethelper][kham-content] already loaded");
} else {
    window.__khamLoaded = true;

    const helper = window.TicketHelperShared;

    // ============================================================
    // 常數（對應 chrome_tixcraft.py L103-106）
    // ============================================================
    const CONST_FROM_TOP_TO_BOTTOM = "from top to bottom";
    const CONST_FROM_BOTTOM_TO_TOP = "from bottom to top";
    const CONST_CENTER = "center";
    const CONST_RANDOM = "random";

    // jQuery UI 對話框的「確定」按鈕（py L8988 / L9617 等多處）
    const UI_DIALOG_BUTTON_SELECTOR = "div.ui-dialog-buttonset > button.ui-button";
    const UI_DIALOG_MESSAGE_SELECTOR = "div.ui-dialog > div#dialog-message.ui-dialog-content";

    // 點擊後頁面跳轉前的冷卻時間
    const CLICK_COOLDOWN_MS = 1500;
    // 加入購物車後等待結果的冷卻時間
    const SUBMIT_COOLDOWN_MS = 3000;

    const DEFAULT_OCR_API_URL = "http://localhost:5511/ocr";

    // 預設設定（內部一律 snake_case，對應 Python 的 config_dict）
    const DEFAULT_CONFIG = {
        buy_count: 2,                       // config_dict["ticket_number"]
        date_auto_select_enable: true,      // date_auto_select.enable
        choose_date: [],                    // date_auto_select.date_keyword
        date_mode: CONST_RANDOM,            // date_auto_select.mode
        area_auto_select_enable: true,      // area_auto_select.enable
        choose_area: [],                    // area_auto_select.area_keyword
        area_mode: CONST_RANDOM,            // area_auto_select.mode
        exclude_area: [],                   // keyword_exclude
        auto_reload_coming_soon: true,      // tixcraft.auto_reload_coming_soon_page
        disable_adjacent_seat: false,       // advanced.disable_adjacent_seat
        reload_delay: 0.1,                  // advanced.auto_reload_page_interval
        date_fallback: "refresh",           // 擴充功能專屬：找不到場次時的策略
        area_fallback: "refresh",           // 擴充功能專屬：找不到區域時的策略
        target_url: "",                     // 首頁導向用
        ocr_api_url: DEFAULT_OCR_API_URL,   // 擴充功能專屬：本機 OCR 服務
        sale_start_at: 0,                   // 擴充功能專屬：排程啟動的絕對時間（毫秒），0 代表立即執行
    };

    /**
     * 轉成 OCR 辨識端點（規則與 popup.js khGetOcrBaseUrl 一致）
     * - 結尾有斜線視為服務根路徑：https://example.com/ocr/ → https://example.com/ocr/ocr
     * - 否則以 /ocr 結尾就是端點本身：http://localhost:5511/ocr → 不變
     */
    function normalizeOcrApiUrl(value) {
        const raw = String(value || DEFAULT_OCR_API_URL).trim();
        if (raw.endsWith("/")) return `${raw.replace(/\/+$/, "")}/ocr`;
        return raw.endsWith("/ocr") ? raw : `${raw}/ocr`;
    }

    /**
     * 正規化使用者輸入的設定
     * 同時接受 popup / background 傳來的 camelCase 與內部的 snake_case
     */
    function normalizeConfig(raw = {}) {
        const bool = (value, fallback) => (value === undefined || value === null ? fallback : value !== false);
        const mode = value => {
            const list = [CONST_FROM_TOP_TO_BOTTOM, CONST_FROM_BOTTOM_TO_TOP, CONST_CENTER, CONST_RANDOM];
            return list.includes(value) ? value : CONST_RANDOM;
        };

        return {
            buy_count: Math.max(1, Number(raw.buyCount ?? raw.buy_count ?? 2) || 2),
            date_auto_select_enable: bool(raw.dateAutoSelect ?? raw.date_auto_select_enable, true),
            choose_date: helper.normalizeKeywordList(raw.chooseDate ?? raw.choose_date ?? []),
            date_mode: mode(raw.dateMode ?? raw.date_mode),
            area_auto_select_enable: bool(raw.areaAutoSelect ?? raw.area_auto_select_enable, true),
            choose_area: helper.normalizeKeywordList(raw.chooseArea ?? raw.choose_area ?? []),
            area_mode: mode(raw.areaMode ?? raw.area_mode),
            exclude_area: helper.normalizeKeywordList(raw.excludeArea ?? raw.exclude_area ?? []),
            auto_reload_coming_soon: bool(raw.autoReloadComingSoon ?? raw.auto_reload_coming_soon, true),
            disable_adjacent_seat: bool(raw.disableAdjacentSeat ?? raw.disable_adjacent_seat, false),
            reload_delay: Math.max(0, Number(raw.reloadDelay ?? raw.reload_delay ?? 0.1) || 0),
            date_fallback: raw.dateFallback ?? raw.date_fallback ?? "refresh",
            area_fallback: raw.areaFallback ?? raw.area_fallback ?? "refresh",
            target_url: String(raw.targetUrl ?? raw.target_url ?? "").trim(),
            ocr_api_url: normalizeOcrApiUrl(raw.ocrApiUrl ?? raw.ocr_api_url),
            sale_start_at: Math.max(0, Number(raw.scheduledStartAt ?? raw.sale_start_at ?? 0) || 0),
        };
    }

    // 建立流程控制器（與 ticketplus 模組相同的機制）
    const controller = helper.createContentController({
        source: "kham-content",
        storageRunningKey: "kham_isRunning",
        storageConfigKey: "kham_runningConfig",
        defaultConfig: DEFAULT_CONFIG,
        parseConfig: normalizeConfig,
        onStart: async (config, meta) => {
            await runMainLoop(config, meta.token);
        },
        onResume: async (config, meta) => {
            controller.sendLog("偵測到寬宏進行中設定，自動恢復流程", "info");
            await runMainLoop(config, meta.token);
        },
    });

    function isStopped() {
        return controller.isStopped();
    }

    // 主迴圈每 50ms 跑一次，相同訊息連續輸出會洗版，因此做去重
    let lastLogText = "";
    function sendLogKham(text, type = "info") {
        if (text === lastLogText) return;
        lastLogText = text;
        controller.sendLog(text, type);
    }

    function sendEventKham(event, extra = {}) {
        controller.sendEvent(event, extra);
    }

    // ============================================================
    // alert / confirm 攔截與恢復（對應 kham-alert-override.js）
    // ============================================================
    const originalAlert = window.alert;
    const originalConfirm = window.confirm;

    window.addEventListener("__kham_alert", event => {
        const message = event.detail ?? "";
        if (!message) return;
        sendLogKham(`攔截 alert：${message}`, "warn");
        window.alert = originalAlert;
    });

    window.addEventListener("__kham_confirm", event => {
        const message = event.detail ?? "";
        if (!message) return;
        sendLogKham(`攔截 confirm：${message}`, "warn");
        window.confirm = originalConfirm;
    });

    // ============================================================
    // 共用工具（自 util.py / chrome_tixcraft.py 移植，與 ticketplus-content.js 相同）
    // ============================================================

    /**
     * util.py:70 remove_html_tags
     * Python 的 '<.*?>' 中的 . 不匹配換行，因此這裡用 [^\n] 保持一致行為
     */
    function removeHtmlTags(text) {
        if (text === null || text === undefined) return "";
        return String(text).replace(/<[^\n]*?>/g, "").trim();
    }

    /**
     * util.py:296 format_keyword_string
     * 比對前的正規化：全形斜線轉半形、去掉全形空白/逗號/半形逗號/$/半形空白，最後轉小寫
     */
    function formatKeywordString(keyword) {
        if (keyword === null || keyword === undefined) return keyword;
        let result = String(keyword);
        if (result.length === 0) return result;
        result = result.split("／").join("/");
        result = result.split("　").join("");
        result = result.split(",").join("");
        result = result.split("，").join("");
        result = result.split("$").join("");
        result = result.split(" ").join("").toLowerCase();
        return result;
    }

    /**
     * util.py:1308 is_row_match_keyword
     * [與 Python 的差異] 關鍵字清空時代表「不排除任何項目」（同 ticketplus 模組）
     */
    function isRowMatchKeyword(keywordList, rowText) {
        const normalizedRow = formatKeywordString(rowText);

        let isMatchKeyword = false;
        if (keywordList.length > 0 && normalizedRow.length > 0) {
            for (const itemList of keywordList) {
                if (itemList.length > 0) {
                    if (itemList.includes(" ")) {
                        const keywordItemArray = itemList.split(" ");
                        let isMatchAll = true;
                        for (const eachItem of keywordItemArray) {
                            if (!normalizedRow.includes(formatKeywordString(eachItem))) {
                                isMatchAll = false;
                            }
                        }
                        if (isMatchAll) isMatchKeyword = true;
                    } else if (normalizedRow.includes(formatKeywordString(itemList))) {
                        isMatchKeyword = true;
                    }
                } else {
                    isMatchKeyword = true;
                }
                if (isMatchKeyword) break;
            }
        }
        return isMatchKeyword;
    }

    /** util.py:1342 reset_row_text_if_match_keyword_exclude */
    function resetRowTextIfMatchKeywordExclude(config, rowText) {
        return isRowMatchKeyword(config.exclude_area, rowText);
    }

    /** util.py:1216 get_matched_blocks_by_keyword_item_set */
    function getMatchedBlocksByKeywordItemSet(config, autoSelectMode, keywordItemSet, formatedAreaList) {
        const matchedBlocks = [];
        for (const row of formatedAreaList) {
            let rowText = "";
            try {
                rowText = removeHtmlTags(row.innerHTML);
            } catch (_) {
                break;
            }

            if (rowText.length > 0 && resetRowTextIfMatchKeywordExclude(config, rowText)) {
                rowText = "";
            }

            if (rowText.length > 0) {
                rowText = formatKeywordString(rowText);

                let isMatchAll = false;
                if (keywordItemSet.includes(" ")) {
                    isMatchAll = true;
                    for (const keywordItem of keywordItemSet.split(" ")) {
                        if (!rowText.includes(formatKeywordString(keywordItem))) {
                            isMatchAll = false;
                        }
                    }
                } else if (rowText.includes(formatKeywordString(keywordItemSet))) {
                    isMatchAll = true;
                }

                if (isMatchAll) {
                    matchedBlocks.push(row);
                    if (autoSelectMode === CONST_FROM_TOP_TO_BOTTOM) break;
                }
            }
        }
        return matchedBlocks;
    }

    /** util.py:1293 get_matched_blocks_by_keyword */
    function getMatchedBlocksByKeyword(config, autoSelectMode, keywordList, formatedAreaList) {
        let matchedBlocks = [];
        for (const keywordItemSet of keywordList) {
            matchedBlocks = getMatchedBlocksByKeywordItemSet(config, autoSelectMode, keywordItemSet, formatedAreaList);
            if (matchedBlocks.length > 0) break;
        }
        return matchedBlocks;
    }

    /** util.py:1268 get_target_item_from_matched_list */
    function getTargetItemFromMatchedList(matchedBlocks, autoSelectMode) {
        if (matchedBlocks === null || matchedBlocks === undefined) return null;

        const count = matchedBlocks.length;
        if (count === 0) return null;

        let targetRowIndex = 0;
        if (autoSelectMode === CONST_FROM_BOTTOM_TO_TOP) {
            targetRowIndex = count - 1;
        }
        if (autoSelectMode === CONST_RANDOM) {
            if (count > 1) targetRowIndex = Math.floor(Math.random() * count);
        }
        if (autoSelectMode === CONST_CENTER) {
            if (count > 2) targetRowIndex = Math.floor(count / 2);
        }
        return matchedBlocks[targetRowIndex];
    }

    /** chrome_tixcraft.py:976 press_button */
    function pressButton(selector, context = document) {
        try {
            const button = context.querySelector(selector);
            if (button && !button.disabled) {
                button.click();
                return true;
            }
        } catch (_) {
            // 與 Python 相同：忽略例外
        }
        return false;
    }

    /** chrome_tixcraft.py force_check_checkbox */
    function forceCheckCheckbox(checkbox) {
        if (!checkbox) return false;
        if (checkbox.disabled) return false;
        if (checkbox.checked) return true;

        try {
            checkbox.click();
            return true;
        } catch (_) {
            return false;
        }
    }

    /** 元素是否可見（對應 Selenium 的 is_displayed） */
    function isVisible(element) {
        if (!element) return false;
        return element.offsetParent !== null || element.getClientRects().length > 0;
    }

    /**
     * chrome_tixcraft.py:5531 assign_text
     * 欄位可見且可用時才填；空值直接填，值等於 overwriteWhen 時覆寫
     */
    function assignText(selector, value, overwriteWhen = "") {
        const val = String(value ?? "");
        if (val.length === 0) return false;

        const element = document.querySelector(selector);
        if (!element || element.disabled || !isVisible(element)) return false;

        const inputedText = element.value ?? "";
        let isDoKeyin = false;
        if (inputedText.length === 0) {
            isDoKeyin = true;
        } else if (inputedText === val) {
            return true;
        } else if (overwriteWhen.length > 0 && overwriteWhen === inputedText) {
            isDoKeyin = true;
        }

        if (isDoKeyin) {
            helper.typeInput(element, val);
            return true;
        }
        return false;
    }

    /**
     * 點擊冷卻：寬宏是整頁 postback，點擊後到頁面跳轉之間主迴圈還會再跑好幾輪，
     * 同一個動作在冷卻時間內只執行一次
     */
    const actionTimestamps = new Map();
    function canRunAction(key, cooldownMs = CLICK_COOLDOWN_MS) {
        const now = Date.now();
        const last = actionTimestamps.get(key) ?? 0;
        if (now - last < cooldownMs) return false;
        actionTimestamps.set(key, now);
        return true;
    }

    /** 頁面仍在解析中時不做「找不到就重整」的判斷，避免把尚未載入的表格當成沒有票 */
    function isDomReady() {
        return document.readyState !== "loading";
    }

    /**
     * 重新整理頁面
     * Python 是 driver.refresh() 之後再 sleep(auto_reload_page_interval)，
     * 瀏覽器端 reload 會直接終止腳本，因此改為先等待相同的時間再 reload。
     */
    // 導向被擋下時，等待多久才允許下一輪再重整
    const RELOAD_RETRY_MS = 3000;
    let isReloading = false;
    let reloadRetryTimer = null;

    function resetReloadState() {
        isReloading = false;
        if (reloadRetryTimer !== null) {
            clearTimeout(reloadRetryTimer);
            reloadRetryTimer = null;
        }
    }

    async function reloadPage(config, reason) {
        if (isReloading) return;
        isReloading = true;
        sendLogKham(`${reason}，重新整理頁面`, "warn");
        sendEventKham("RELOAD");
        await helper.delay(50);
        if (config.reload_delay > 0) {
            await helper.delay(config.reload_delay * 1000);
        }

        // 寬宏是 ASP.NET 頁面，由 postback 進入的頁面呼叫 reload() 會重送表單
        // （跳出「確認重新提交表單」而卡住），因此改以 GET 重新導向同一網址。
        // 網址帶 # 時 replace 只會捲動、不會載入，才退回 reload()。
        if (window.location.hash) {
            window.location.reload();
        } else {
            window.location.replace(window.location.href);
        }

        // 正常情況頁面已卸載、這段不會執行；若導向被擋下，解除旗標讓下一輪重試，
        // 否則之後每一輪（包含重新按「開始搶票」）都會直接略過重整
        reloadRetryTimer = setTimeout(() => {
            reloadRetryTimer = null;
            isReloading = false;
            lastLogText = "";
            sendLogKham("頁面沒有成功重新整理，下一輪重試", "warn");
        }, RELOAD_RETRY_MS);
    }

    /** 取得 jQuery UI 對話框的訊息文字 */
    function getUiDialogMessage() {
        const message = document.querySelector(UI_DIALOG_MESSAGE_SELECTOR);
        if (!message || !isVisible(message)) return "";
        return (message.innerText || message.textContent || "").replace(/\s+/g, " ").trim();
    }

    /** 關閉 jQuery UI 對話框，並把訊息寫進日誌 */
    function closeUiDialog() {
        const message = getUiDialogMessage();
        const isClosed = pressButton(UI_DIALOG_BUTTON_SELECTOR);
        if (isClosed && message) {
            sendLogKham(`關閉對話框：${message}`, "warn");
        }
        return isClosed;
    }

    function isTicketDomain(domainName) {
        return domainName.includes("ticket.com.tw");
    }

    /** 網址的查詢參數名稱（轉小寫） */
    function getQueryParamNames(url) {
        try {
            return new Set(Array.from(new URL(url).searchParams.keys(), name => name.toLowerCase()));
        } catch (_) {
            return new Set();
        }
    }

    /** kham_main 的 model_name：url.split('/')[5] 取前 7 碼（例如 UTK0204） */
    function getModelName(url) {
        let modelName = url.split("/")[5] ?? "";
        if (modelName.length > 7) modelName = modelName.slice(0, 7);
        return modelName;
    }

    // ============================================================
    // 步驟函式
    // ============================================================

    /** chrome_tixcraft.py:8767 khan_go_buy_redirect */
    function khamGoBuyRedirect(domainName) {
        if (!canRunAction("go-buy")) return false;

        let isButtonClicked = false;
        if (domainName.includes("kham.com")) {
            isButtonClicked = pressButton("div#content > p > a > button[onclick].red");
        }
        if (isTicketDomain(domainName)) {
            isButtonClicked = pressButton("div.row > div > a.btn.btn-order.btn-block");
        }
        if (isButtonClicked) {
            sendLogKham("已按下「立即購買」", "success");
        } else {
            // 沒點到就不佔用冷卻時間
            actionTimestamps.delete("go-buy");
        }
        return isButtonClicked;
    }

    /**
     * chrome_tixcraft.py:8786 hkam_date_auto_select
     * 場次列表：挑選可購買的場次並按下購票按鈕
     */
    async function khamDateAutoSelect(domainName, config) {
        const autoSelectMode = config.date_mode;
        const dateKeywordList = config.choose_date;

        let mySelector = "table.eventTABLE > tbody > tr";
        if (isTicketDomain(domainName)) {
            mySelector = "div.description > table.table.table-striped.itable > tbody > tr";
        }
        const areaList = Array.from(document.querySelectorAll(mySelector));

        // PS: 部分區塊由 ajax 產生，第一次不一定出現
        let formatedAreaList = null;
        if (areaList.length > 0) {
            formatedAreaList = [];

            for (const row of areaList) {
                let rowText = "";
                let rowHtml = "";
                try {
                    rowHtml = row.innerHTML;
                    rowText = removeHtmlTags(rowHtml);
                } catch (_) {
                    break;
                }

                if (rowText.length > 0 && resetRowTextIfMatchKeywordExclude(config, rowText)) {
                    rowText = "";
                }

                if (rowText.length > 0 && rowHtml.includes("<button") && rowHtml.includes(' disabled">')) {
                    rowText = "";
                }

                // kham / ticket：必須有「立即訂購」或「點此購票」按鈕
                if (rowText.length > 0) {
                    if (rowHtml.includes("<button")) {
                        const buyable = rowText.includes("立即訂購") || rowText.includes("點此購票");
                        if (!buyable) rowText = "";
                    } else {
                        rowText = "";
                    }
                }

                // 第 4 欄的票價全部被標示為停售時略過
                if (rowText.length > 0) {
                    const priceDisabledHtml = isTicketDomain(domainName) ? "<del>" : '"lightblue"';
                    if (rowHtml.includes("<td")) {
                        const tdArray = rowHtml.split("<td");
                        if (tdArray.length > 3) {
                            const priceArray = tdArray[3].split("、");
                            const isAllPriceDisabled = priceArray.every(eachPrice => eachPrice.includes(priceDisabledHtml));
                            if (isAllPriceDisabled) rowText = "";
                        }
                    }
                }

                if (rowText.length > 0) formatedAreaList.push(row);
            }
        }

        let matchedBlocks = null;
        if (formatedAreaList !== null && formatedAreaList.length > 0) {
            if (dateKeywordList.length === 0) {
                matchedBlocks = formatedAreaList;
            } else {
                matchedBlocks = getMatchedBlocksByKeyword(config, autoSelectMode, dateKeywordList, formatedAreaList);

                // 擴充功能專屬：找不到符合場次時改選可購場次
                if (matchedBlocks.length === 0 && config.date_fallback === "select_first") {
                    sendLogKham("找不到符合關鍵字的場次，改選可購買場次", "warn");
                    matchedBlocks = formatedAreaList;
                }
            }
        }

        const targetArea = getTargetItemFromMatchedList(matchedBlocks, autoSelectMode);
        let isDateAssignByBot = false;
        if (targetArea) {
            const targetButton = targetArea.querySelector("button");
            if (targetButton && !targetButton.disabled && canRunAction("date-click")) {
                try {
                    targetButton.click();
                    isDateAssignByBot = true;
                    sendLogKham(`已選定場次：${removeHtmlTags(targetArea.innerHTML).replace(/\s+/g, " ")}`, "success");
                } catch (_) {
                    // 與 Python 相同：忽略例外
                }
            } else if (targetButton) {
                // 冷卻中：視為已處理，不按「尚未開賣」對話框
                isDateAssignByBot = true;
            }
        } else if (config.auto_reload_coming_soon && isDomReady()) {
            // [PS] 只有在「可購場次清單為空陣列」時才重整（有列表但都不能買）
            if (formatedAreaList !== null && formatedAreaList.length === 0) {
                await reloadPage(config, "目前沒有可購買場次");
            } else if (formatedAreaList !== null && dateKeywordList.length > 0) {
                // 擴充功能專屬：有可購場次但不符合關鍵字，依 date_fallback=refresh 重整
                await reloadPage(config, "沒有符合關鍵字的場次");
            }
        }

        return isDateAssignByBot;
    }

    /** chrome_tixcraft.py:8975 kham_product */
    async function khamProduct(domainName, config) {
        const isDateAssignByBot = await khamDateAutoSelect(domainName, config);
        if (!isDateAssignByBot) {
            // 關閉「尚未開賣」對話框
            closeUiDialog();
        }
        return isDateAssignByBot;
    }

    /**
     * chrome_tixcraft.py:8994 kham_area_auto_select
     * @returns {{isNeedRefresh:boolean, isPriceAssignByBot:boolean}}
     */
    function khamAreaAutoSelect(domainName, config, areaKeywordItem) {
        const autoSelectMode = config.area_mode;

        let isPriceAssignByBot = false;
        let isNeedRefresh = false;

        let mySelector = "table#salesTable > tbody > tr[class='status_tr']";
        if (isTicketDomain(domainName)) {
            mySelector = "li.main";
        }
        const areaList = Array.from(document.querySelectorAll(mySelector));

        let matchedBlocks = null;
        if (areaList.length > 0) {
            matchedBlocks = [];
            const availableRows = [];

            for (const row of areaList) {
                let rowText = "";
                let rowHtml = "";
                try {
                    rowHtml = row.innerHTML;
                    rowText = removeHtmlTags(rowHtml);
                } catch (_) {
                    break;
                }

                if (rowText.length > 0) {
                    if (rowText.includes("售完")) rowText = "";
                    if (rowHtml.includes(" Soldout")) rowText = "";
                }

                if (rowText.length > 0 && resetRowTextIfMatchKeywordExclude(config, rowText)) {
                    rowText = "";
                }

                // 最後一欄是剩餘張數，少於購買張數就略過
                if (rowText.length > 0 && config.buy_count > 1) {
                    const maybeTicketCount = rowText.slice(-1);
                    if (/^\d$/.test(maybeTicketCount) && rowHtml.includes("<td")) {
                        const tdArray = rowHtml.split("<td");
                        const ticketCountText = removeHtmlTags(`<td${tdArray[tdArray.length - 1]}`);
                        if (/^\d+$/.test(ticketCountText) && parseInt(ticketCountText, 10) < config.buy_count) {
                            rowText = "";
                        }
                    }
                }

                if (rowText.length > 0) {
                    availableRows.push(row);
                    rowText = formatKeywordString(rowText);

                    let isMatchArea = true;
                    if (areaKeywordItem.length > 0) {
                        for (const areaKeyword of areaKeywordItem.split(" ")) {
                            if (!rowText.includes(formatKeywordString(areaKeyword))) {
                                isMatchArea = false;
                                break;
                            }
                        }
                    }

                    if (isMatchArea) {
                        matchedBlocks.push(row);
                        if (autoSelectMode === CONST_FROM_TOP_TO_BOTTOM) break;
                    }
                }
            }

            if (matchedBlocks.length === 0) {
                // 擴充功能專屬：找不到符合區域時改選可購區域
                if (config.area_fallback === "select_first" && availableRows.length > 0) {
                    sendLogKham("找不到符合關鍵字的區域，改選可購買區域", "warn");
                    matchedBlocks = availableRows;
                } else {
                    matchedBlocks = null;
                    isNeedRefresh = true;
                }
            }
        }

        const targetArea = getTargetItemFromMatchedList(matchedBlocks, autoSelectMode);
        if (targetArea) {
            if (canRunAction("area-click")) {
                try {
                    targetArea.click();
                    isPriceAssignByBot = true;
                    sendLogKham(`已選定區域：${removeHtmlTags(targetArea.innerHTML).replace(/\s+/g, " ")}`, "success");
                } catch (_) {
                    // 與 Python 相同：忽略例外
                }
            } else {
                isPriceAssignByBot = true;
            }
        }

        return { isNeedRefresh, isPriceAssignByBot };
    }

    /**
     * chrome_tixcraft.py:9325 kham_performance
     * 依序試每個區域關鍵字，全部沒有可選區域時重整；之後處理驗證碼
     */
    async function khamPerformance(config, domainName, modelName) {
        let isPriceAssignByBot = false;
        let isNeedRefresh = false;

        const areaKeywordArray = config.choose_area;
        if (areaKeywordArray.length > 0) {
            for (const areaKeywordItem of areaKeywordArray) {
                const result = khamAreaAutoSelect(domainName, config, areaKeywordItem);
                isNeedRefresh = result.isNeedRefresh;
                isPriceAssignByBot = result.isPriceAssignByBot;
                if (!isNeedRefresh) break;
                sendLogKham(`關鍵字沒有可選區域：${areaKeywordItem}`, "warn");
            }
        } else {
            const result = khamAreaAutoSelect(domainName, config, "");
            isNeedRefresh = result.isNeedRefresh;
            isPriceAssignByBot = result.isPriceAssignByBot;
        }

        if (isNeedRefresh && isDomReady()) {
            await reloadPage(config, "目前沒有可購買區域");
            return { isPriceAssignByBot, isCaptchaSent: false };
        }

        const isCaptchaSent = await khamCaptcha(config, modelName);
        return { isPriceAssignByBot, isCaptchaSent };
    }

    /**
     * chrome_tixcraft.py:9243 kham_switch_to_auto_seat
     * [與 Python 的差異] 讀按鈕本身的 class，已是 red（選取中）就不再點
     */
    //
    // 購票頁的「購買方式」：
    //   <div id="choice">
    //     <button id="BUY_TYPE_1" class="red">自行選位</button>
    //     <button id="BUY_TYPE_2">電腦配位</button>
    //   </div>
    // 目前選中的按鈕帶 class="red"。一律優先切到「電腦配位」，
    // 點了幾次仍切不過去才退回座位圖自行選位。
    //
    // 回傳狀態：
    //   "auto"    已是電腦配位
    //   "pending" 已點擊，等待畫面切換
    //   "manual"  切換失敗，改用自行選位
    //   "none"    此頁沒有購買方式可選
    const AUTO_SEAT_MAX_ATTEMPTS = 3;
    let autoSeatAttempts = 0;
    let autoSeatPageUrl = "";

    function switchToAutoSeat(isSelected, target) {
        if (autoSeatPageUrl !== window.location.href) {
            autoSeatPageUrl = window.location.href;
            autoSeatAttempts = 0;
        }

        if (isSelected) return "auto";
        if (autoSeatAttempts >= AUTO_SEAT_MAX_ATTEMPTS) {
            sendLogKham(`切換電腦配位 ${AUTO_SEAT_MAX_ATTEMPTS} 次都沒有成功，改為自行選位`, "warn");
            return "manual";
        }
        if (!canRunAction("auto-seat")) return "pending";

        try {
            target.click();
            autoSeatAttempts += 1;
            sendLogKham("切換為電腦配位", "info");
        } catch (_) {
            autoSeatAttempts += 1;
        }
        return "pending";
    }

    function khamSwitchToAutoSeat() {
        const button = document.querySelector("#BUY_TYPE_2");
        if (!button) return "none";
        return switchToAutoSeat(button.classList.contains("red"), button);
    }

    /**
     * chrome_tixcraft.py:9284 ticket_switch_to_auto_seat
     * [與 Python 的差異] 讀 radio 本身的 checked，已勾選就不再點
     */
    function ticketSwitchToAutoSeat() {
        const radio = document.querySelector('input[value="BUY_TYPE_2"]');
        if (!radio) return "none";
        return switchToAutoSeat(radio.checked, radio);
    }

    function ensureAutoSeat(domainName) {
        return isTicketDomain(domainName) ? ticketSwitchToAutoSeat() : khamSwitchToAutoSeat();
    }

    /** chrome_tixcraft.py:9380 kham_keyin_captcha_code 的輸入框搜尋順序 */
    function findCaptchaInput() {
        const selectors = [
            // 新版 captcha 元件：<input id="CHK" placeholder="驗證碼 不分大小寫" maxlength="4">
            "input#CHK",
            'input[value="驗證碼"]',
            'input[placeholder="驗證碼"]',
            'input[placeholder="請輸入圖片上符號"]',
            'input[type="text"][maxlength="4"]',
        ];
        for (const selector of selectors) {
            const element = document.querySelector(selector);
            if (element) return element;
        }
        return null;
    }

    /** 清空驗證碼欄位（kham_keyin_captcha_code 不帶 answer 的分支） */
    function clearCaptchaInput() {
        const input = findCaptchaInput();
        if (input) helper.typeInput(input, "");
    }

    /** 驗證碼欄位目前是否已有 4 碼答案（"驗證碼" 是頁面預設的提示文字） */
    function getFilledCaptcha() {
        const input = findCaptchaInput();
        if (!input) return "";
        const value = (input.value ?? "").trim();
        if (value === "驗證碼") return "";
        return value;
    }

    /** OCR 驗證碼辨識（沿用 tixcraft-content.js recognizeCaptcha） */
    async function recognizeCaptcha(config, imgEl) {
        const base64 = await helper.imageElementToBase64(imgEl);

        const result = await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
                { action: "OCR_REQUEST", ocrApiUrl: config.ocr_api_url, image: base64 },
                response => {
                    if (chrome.runtime.lastError) {
                        reject(new Error(chrome.runtime.lastError.message));
                        return;
                    }
                    if (!response?.success) {
                        reject(new Error(response?.error || "OCR request failed"));
                        return;
                    }
                    resolve(response.data);
                }
            );
        });

        if (!result?.success) {
            throw new Error(result?.error || "OCR result invalid");
        }
        return String(result.code ?? "").trim();
    }

    /** 換一張新的驗證碼圖片（py L9536） */
    function refreshCaptchaImage(modelName) {
        const image = document.getElementById("chk_pic");
        if (!image) return;

        // 新版 captcha 元件有自己的刷新按鈕（會一併處理「載入中」遮罩），優先使用；
        // content script 無法呼叫頁面的 jQuery，點擊按鈕會在頁面環境執行 onclick
        const refreshButton = document.querySelector('.captcha img[onclick*="captchaInstance"]');
        if (refreshButton) {
            refreshButton.click();
            return;
        }

        const baseUrl = image.dataset.captchaUrl || `/pic.aspx?TYPE=${modelName}`;
        image.src = `${baseUrl}&ts=${Date.now()}`;
    }

    /**
     * chrome_tixcraft.py:9451 kham_auto_ocr + 9563 kham_captcha
     * 驗證碼欄位已有答案就視為已送出；否則辨識 #chk_pic 並填入 4 碼答案。
     * 辨識結果不是 4 碼時換一張圖，下一輪再試。
     * @returns {Promise<boolean>} 驗證碼欄位是否已填好
     */
    let lastOcrAt = 0;
    async function khamCaptcha(config, modelName) {
        const input = findCaptchaInput();
        const image = document.getElementById("chk_pic");

        // 此頁沒有驗證碼
        if (!input && !image) return true;
        if (!input) {
            sendLogKham("找不到驗證碼輸入框", "warn");
            return false;
        }
        if (!image) {
            sendLogKham("找不到驗證碼圖片 #chk_pic", "warn");
            return false;
        }

        if (getFilledCaptcha().length > 0) return true;

        // 圖片尚未載入完成
        if (!image.complete || image.naturalWidth === 0) {
            sendLogKham("驗證碼圖片載入中", "info");
            return false;
        }

        // 換圖後給一點時間載入，也避免 OCR 服務被每 50ms 打一次
        if (Date.now() - lastOcrAt < 300) return false;
        lastOcrAt = Date.now();

        let answer = "";
        try {
            answer = await recognizeCaptcha(config, image);
        } catch (error) {
            sendLogKham(`OCR 辨識失敗：${error.message}`, "error");
            lastOcrAt = Date.now() + 1000;
            return false;
        }

        if (answer.length === 4) {
            // 辨識期間使用者可能已手動輸入
            if (getFilledCaptcha().length === 0) {
                helper.typeInput(input, answer);
            }
            sendLogKham(`OCR 驗證碼：${answer}`, "success");
            return true;
        }

        sendLogKham(`OCR 結果長度不正確（${answer || "空白"}），重新取得驗證碼`, "warn");
        refreshCaptchaImage(modelName);
        return false;
    }

    /**
     * chrome_tixcraft.py:9598 kham_check_captcha_text_error
     * 驗證碼錯誤對話框 → 關閉、清空欄位、換一張圖
     */
    function khamCheckCaptchaTextError(modelName) {
        const message = getUiDialogMessage();
        if (!message.includes("【驗證碼】輸入錯誤")) return false;

        pressButton(UI_DIALOG_BUTTON_SELECTOR);
        clearCaptchaInput();
        refreshCaptchaImage(modelName);
        // 允許立即重新送出
        actionTimestamps.delete("add-cart");
        sendLogKham("驗證碼輸入錯誤，重新辨識", "warn");
        return true;
    }

    /** chrome_tixcraft.py:9627 kham_allow_not_adjacent_seat */
    function khamAllowNotAdjacentSeat() {
        return forceCheckCheckbox(document.querySelector('table.eventTABLE > tbody > tr > td > input[type="checkbox"]'));
    }

    /** chrome_tixcraft.py:9221 ticket_allow_not_adjacent_seat */
    function ticketAllowNotAdjacentSeat() {
        return forceCheckCheckbox(document.querySelector('div.panel > span > input[type="checkbox"]'));
    }

    /** 張數欄位（kham #AMOUNT；ticket 數量輸入框） */
    function assignTicketNumber(domainName, config) {
        const selector = isTicketDomain(domainName) ? 'div.qty-select input[type="text"]' : "#AMOUNT";
        return assignText(selector, config.buy_count, "0");
    }

    /** 加入購物車（冷卻時間內不重複送出） */
    function pressAddCart(selector) {
        const button = document.querySelector(selector);
        if (!button || button.disabled) return false;
        if (!canRunAction("add-cart", SUBMIT_COOLDOWN_MS)) return false;

        try {
            button.click();
            sendLogKham("已按下「加入購物車」，等待結果", "success");
            return true;
        } catch (error) {
            sendLogKham(`按下加入購物車失敗：${error.message}`, "error");
            return false;
        }
    }

    // ============================================================
    // 頁面處理（chrome_tixcraft.py:9649 kham_main）
    // ============================================================

    /**
     * UTK0204：.aspx?performance_id= + product_id=（py kham_main 第一段 performance 分支）
     */
    async function khamPerformancePage(url, domainName, config) {
        const modelName = getModelName(url);

        khamCheckCaptchaTextError(modelName);
        closeUiDialog();

        if (!config.area_auto_select_enable) return;

        // 等待切換到電腦配位後再繼續，避免在自行選位畫面填張數
        if (ensureAutoSeat(domainName) === "pending") return;

        if (domainName.includes("kham.com.tw")) {
            // 移除已售完的列；表格載入完成卻沒有任何可選列時重整（py more_script）
            document.querySelectorAll("tr.Soldout").forEach(row => row.remove());
            const salesTable = document.querySelector("table#salesTable");
            if (salesTable && isDomReady() && document.querySelectorAll("tr.status_tr").length === 0) {
                if (config.auto_reload_coming_soon) {
                    await reloadPage(config, "所有區域皆已售完");
                }
                return;
            }
        }

        const { isCaptchaSent } = await khamPerformance(config, domainName, modelName);

        const isTicketNumberAssigned = assignTicketNumber(domainName, config);

        if (config.disable_adjacent_seat) {
            if (isTicketDomain(domainName)) {
                ticketAllowNotAdjacentSeat();
            } else {
                khamAllowNotAdjacentSeat();
            }
        }

        if (isTicketNumberAssigned && isCaptchaSent) {
            const selector = isTicketDomain(domainName) ? 'a[onclick="return chkCart();"]' : "#addcart";
            pressAddCart(selector);
        }
    }

    // ── 座位圖自動選位（擴充功能專屬，Python 端無對應）──────────────
    //
    // 部分場次的 UTK0205 不是填張數，而是 #locationChoice > table#TBL 座位圖：
    //   td.empty[title="VIP區-12排-39號"] 可選、td.people 已售、td.SeatAddCart 已被加入購物車
    // 點擊後被選取的格子 class 會改變（不再是 empty），以此確認選位成功。

    const SEAT_TABLE_SELECTOR = "#locationChoice table#TBL, table#TBL";
    // 點擊後多久 class 仍是 empty 就視為沒點到，允許重新選位
    const SEAT_CLICK_CONFIRM_MS = 800;

    // title → 點擊時間；只記錄本擴充功能點過的座位，避免重複點擊把座位取消
    const clickedSeats = new Map();
    let seatPageUrl = "";
    const reportedSeatClass = new Set();

    function getSeatCell(table, title) {
        return Array.from(table.querySelectorAll("td[title]")).find(cell => cell.title === title) ?? null;
    }

    /** 已確認選取的座位數（點過且 class 已不是 empty） */
    function countSelectedSeats(table) {
        let selectedCount = 0;
        for (const [title, clickedAt] of clickedSeats) {
            const cell = getSeatCell(table, title);
            if (!cell) {
                clickedSeats.delete(title);
                continue;
            }
            if (!cell.classList.contains("empty")) {
                selectedCount += 1;
                // 回報一次選取後的 class，方便確認網站的「已選取」樣式
                if (!reportedSeatClass.has(title)) {
                    reportedSeatClass.add(title);
                    sendLogKham(`座位 ${title} 已選取（class="${cell.className}"）`, "success");
                }
            } else if (Date.now() - clickedAt > SEAT_CLICK_CONFIRM_MS) {
                sendLogKham(`座位 ${title} 點擊後沒有被選取，重新選位`, "warn");
                clickedSeats.delete(title);
            } else {
                // 剛點擊、畫面尚未更新，先視為已選取，避免同一輪多點
                selectedCount += 1;
            }
        }
        return selectedCount;
    }

    /** 每一排的可選座位，保留欄位索引以判斷是否相鄰 */
    function getEmptySeatRows(table, config) {
        const rows = [];
        for (const tr of Array.from(table.rows)) {
            const seats = [];
            Array.from(tr.cells).forEach((cell, index) => {
                if (!cell.classList.contains("empty") || !cell.title) return;
                if (clickedSeats.has(cell.title)) return;
                if (resetRowTextIfMatchKeywordExclude(config, cell.title)) return;
                seats.push({ cell, index });
            });
            if (seats.length > 0) rows.push(seats);
        }
        return rows;
    }

    /** 找出同一排中連續 count 個空位（欄位索引相連） */
    function findAdjacentSeats(rows, count) {
        const candidates = [];
        for (const seats of rows) {
            for (let start = 0; start + count <= seats.length; start += 1) {
                const group = seats.slice(start, start + count);
                const isAdjacent = group.every((seat, i) => i === 0 || seat.index === group[i - 1].index + 1);
                if (isAdjacent) candidates.push(group);
            }
        }
        return candidates;
    }

    /**
     * 座位圖選位
     * @returns {boolean|null} null 代表此頁沒有座位圖；true 代表已選滿張數
     */
    async function khamAutoSelectSeats(config) {
        const table = document.querySelector(SEAT_TABLE_SELECTOR);
        if (!table) return null;

        if (seatPageUrl !== window.location.href) {
            seatPageUrl = window.location.href;
            clickedSeats.clear();
            reportedSeatClass.clear();
        }

        const selectedCount = countSelectedSeats(table);
        const needCount = config.buy_count - selectedCount;
        if (needCount <= 0) return true;

        const rows = getEmptySeatRows(table, config);
        const totalEmpty = rows.reduce((sum, seats) => sum + seats.length, 0);
        if (totalEmpty === 0) {
            if (config.auto_reload_coming_soon && isDomReady()) {
                await reloadPage(config, "座位圖沒有可選座位");
            }
            return false;
        }

        let targetSeats = [];
        if (selectedCount === 0) {
            // 優先挑同一排相鄰的座位，依區域選取模式決定挑哪一組
            const adjacentGroups = findAdjacentSeats(rows, needCount);
            const group = getTargetItemFromMatchedList(adjacentGroups, config.area_mode);
            if (group) {
                targetSeats = group;
            } else if (config.disable_adjacent_seat || needCount === 1) {
                targetSeats = rows.flat().slice(0, needCount);
            } else {
                sendLogKham(`座位圖沒有 ${needCount} 個相鄰空位（可在進階設定啟用「允許非連續座位」）`, "warn");
                if (config.auto_reload_coming_soon && isDomReady()) {
                    await reloadPage(config, "沒有相鄰空位");
                }
                return false;
            }
        } else {
            // 補選不足的張數：已有座位時不再要求相鄰
            targetSeats = rows.flat().slice(0, needCount);
        }

        for (const { cell } of targetSeats) {
            clickedSeats.set(cell.title, Date.now());
            cell.click();
        }
        sendLogKham(`點選座位：${targetSeats.map(seat => seat.cell.title).join("、")}`, "info");
        return false;
    }

    /**
     * UTK0205：performance_id + performance_price_area_id（py kham_main 第二段）
     */
    async function khamPriceAreaPage(url, domainName, config) {
        const modelName = getModelName(url);

        khamCheckCaptchaTextError(modelName);

        if (config.disable_adjacent_seat) {
            if (isTicketDomain(domainName)) {
                ticketAllowNotAdjacentSeat();
            } else {
                khamAllowNotAdjacentSeat();
            }
        }

        closeUiDialog();

        // 優先電腦配位：已切換就填張數；切換失敗才改用座位圖自行選位
        let seatResult = null;
        if (config.area_auto_select_enable) {
            const seatMode = ensureAutoSeat(domainName);
            if (seatMode === "pending") return;
            if (seatMode !== "auto") {
                seatResult = await khamAutoSelectSeats(config);
            }
        }
        const isCaptchaSent = await khamCaptcha(config, modelName);
        const isTicketNumberAssigned = seatResult === null
            ? assignTicketNumber(domainName, config)
            : seatResult;

        if (isTicketNumberAssigned && isCaptchaSent) {
            const selector = isTicketDomain(domainName)
                ? 'a[onclick="return chkCart();"]'
                : 'button[onclick="addShoppingCart();return false;"]';
            pressAddCart(selector);
        }
    }

    // 首頁清單（py kham_main home_url_list，不含 udn）
    const HOME_URL_LIST = [
        "https://kham.com.tw/",
        "https://kham.com.tw/application/utk01/utk0101_.aspx",
        "https://kham.com.tw/application/utk01/utk0101_03.aspx",
        "https://ticket.com.tw/application/utk01/utk0101_.aspx",
        "https://kham.com.tw/application/utk02/utk0201_040.aspx",
    ];

    // 進入購物車頁後的收尾狀態：避免使用者返回購票頁時再被下一單
    let flowCompleted = false;

    async function finishKhamFlow() {
        flowCompleted = true;
        await controller.storageSet({ kham_isRunning: false });
        controller.requestStop();
    }

    async function khamMain(url, config) {
        const lowerUrl = url.toLowerCase().replace("://www.", "://");
        const domainName = url.split("/")[2] ?? "";
        const segmentCount = url.split("/").length;

        // 購物車頁：流程完成（擴充功能專屬，需實測確認網址）
        if (lowerUrl.includes("/utk02/utk0206_")) {
            if (!flowCompleted) {
                sendLogKham("已進入購物車頁，請盡快完成結帳", "success");
                sendEventKham("DONE");
                notifyKham();
                await finishKhamFlow();
            }
            return;
        }

        if (HOME_URL_LIST.includes(lowerUrl)) {
            document.querySelectorAll(".popoutBG").forEach(element => element.remove());
        }

        // 停在網站根目錄時導向使用者設定的活動網址
        if (config.target_url && new URL(url).pathname === "/" && canRunAction("target-url", 5000)) {
            sendLogKham("跳轉至目標活動網址", "info");
            window.location.href = config.target_url;
            return;
        }

        // https://kham.com.tw/application/UTK02/UTK0201_.aspx?PRODUCT_ID=XXX
        if (lowerUrl.includes("utk0201_.aspx?product_id=") && segmentCount === 6) {
            khamGoBuyRedirect(domainName);
        }

        if (lowerUrl.includes("utk0201_040.aspx?agid=") && segmentCount === 6) {
            khamGoBuyRedirect(domainName);
        }

        // https://kham.com.tw/application/UTK02/UTK0201_00.aspx?PRODUCT_ID=N28TFATD
        if (lowerUrl.includes("utk0201_00.aspx?product_id=") && segmentCount === 6) {
            if (config.date_auto_select_enable) {
                await khamProduct(domainName, config);
            }
        }

        if (lowerUrl.includes("/application/utk01/utk0101_.aspx")) {
            if (config.date_auto_select_enable) {
                await khamProduct(domainName, config);
            }
        }

        // Python 以字串 ".aspx?performance_id=" 判斷，要求 PERFORMANCE_ID 必須是第一個參數；
        // 網站參數順序不同時整頁都不會動作，因此改用參數名稱判斷（不分大小寫、不限順序）
        const queryNames = getQueryParamNames(url);
        const hasPerformanceId = queryNames.has("performance_id");

        // https://kham.com.tw/application/UTK02/UTK0205_.aspx?PERFORMANCE_ID=XXX&GROUP_ID=30&PERFORMANCE_PRICE_AREA_ID=XXX
        if (hasPerformanceId && queryNames.has("performance_price_area_id")) {
            await khamPriceAreaPage(url, domainName, config);
        } else if (hasPerformanceId && queryNames.has("product_id")) {
            // https://kham.com.tw/application/UTK02/UTK0204_.aspx?PERFORMANCE_ID=XXX&PRODUCT_ID=XXX
            await khamPerformancePage(url, domainName, config);
        }

        // 登入頁：只處理對話框與驗證碼，帳密由使用者手動輸入
        if (lowerUrl.includes("/utk13/utk1306_.aspx")) {
            closeUiDialog();
            await khamCaptcha(config, getModelName(url));
        }
    }

    // ============================================================
    // 開賣時間排程（擴充功能專屬，與 ticketplus 模組相同）
    // ============================================================

    function formatCountdown(totalSeconds) {
        const value = Math.max(0, Math.floor(totalSeconds));
        const hh = String(Math.floor(value / 3600)).padStart(2, "0");
        const mm = String(Math.floor((value % 3600) / 60)).padStart(2, "0");
        const ss = String(value % 60).padStart(2, "0");
        return `${hh}:${mm}:${ss}`;
    }

    /**
     * 倒數到設定的開賣啟動時間才進主迴圈
     * @returns {Promise<boolean>} 等到啟動時間回傳 true；被中斷回傳 false
     */
    async function waitUntilSaleStart(config, token) {
        const startAt = config.sale_start_at;
        if (!startAt || startAt <= Date.now()) return true;

        sendLogKham(`⏰ 等待開賣，預計 ${new Date(startAt).toLocaleString("zh-TW")} 啟動`, "info");

        let lastReportedSecond = -1;
        while (Date.now() < startAt) {
            if (token !== controller.state.runToken || isStopped()) {
                sendLogKham("排程等待已取消", "warn");
                return false;
            }

            const remainMs = startAt - Date.now();
            const remainSecond = Math.ceil(remainMs / 1000);

            const reportStep = remainSecond <= 10 ? 1 : (remainSecond <= 60 ? 10 : 60);
            if (remainSecond !== lastReportedSecond && remainSecond % reportStep === 0) {
                lastReportedSecond = remainSecond;
                sendLogKham(`距離啟動還有 ${formatCountdown(remainSecond)}`, "info");
            }

            await helper.delay(Math.min(200, Math.max(10, remainMs)));
        }

        sendLogKham("⏰ 已達啟動時間", "success");
        return true;
    }

    /**
     * 主迴圈：對應 chrome_tixcraft.py main() 的 while True（每 50ms 一輪）
     * 寬宏的場次/區域表格部分由 ajax 產生，因此同一頁面內也需要輪詢。
     */
    async function runMainLoop(config, token) {
        flowCompleted = false;
        // 重新按「開始搶票」時清掉上一輪殘留的狀態，否則重整旗標與日誌去重會讓流程看起來沒動作
        resetReloadState();
        actionTimestamps.clear();
        lastLogText = "";

        if (!(await waitUntilSaleStart(config, token))) return;

        sendLogKham("寬宏搶票流程已啟動", "info");

        while (token === controller.state.runToken && !isStopped()) {
            await helper.delay(50);

            if (token !== controller.state.runToken || isStopped()) break;

            try {
                await khamMain(window.location.href, config);
            } catch (error) {
                // 與 Python 每段都有 except 相同：單輪錯誤不得中斷主迴圈
                sendLogKham(`流程錯誤：${error.message}`, "error");
            }
        }

        sendLogKham("寬宏流程已停止", "warn");
    }

    // ============================================================
    // Discord 通知（沿用各平台慣例，目前留空未設定）
    // ============================================================
    const KHAM_WEBHOOK_URL = "";

    async function notifyKham() {
        if (!KHAM_WEBHOOK_URL) return;

        try {
            await fetch(KHAM_WEBHOOK_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    username: "KHAM Ticket Helper",
                    embeds: [
                        {
                            title: "寬宏售票通知",
                            description: "流程已進入購物車頁面",
                            color: 0x00ff00,
                            fields: [{ name: "時間", value: new Date().toLocaleString("zh-TW") }],
                        },
                    ],
                }),
            });
            sendLogKham("Discord 通知已送出", "success");
        } catch (error) {
            sendLogKham(`Discord 通知失敗：${error.message}`, "error");
        }
    }

    // ============================================================
    // 初始化
    // ============================================================
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        return controller.handleRuntimeMessage(message, sender, sendResponse);
    });

    async function onDomReady() {
        await controller.loadGlobalEnabled();
        await controller.autoResume();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", onDomReady, { once: true });
    } else {
        onDomReady();
    }
}
