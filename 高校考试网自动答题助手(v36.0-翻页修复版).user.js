// ==UserScript==
// @name         高校考试网自动答题助手(v36.0-翻页修复版)
// @namespace    http://tampermonkey.net/
// @version      36.0
// @description  v36.0: 紧急修复翻页功能。根据用户截图，针对 id="PageSplit1_BtnNext" 进行精准点击，并增强对 iframe 内翻页按钮的穿透搜索能力。
// @author       GXHelper
// @match        *://*.gaoxiaokaoshi.com/*
// @match        *://*/ExamList/*
// @match        *://*/Homew/*
// @match        *://*/ExamTmStepMain*
// @match        *://*/ExamPaper*
// @match        *://*/ExamMessage*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @grant        window.close
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    // --- 0. 拦截弹窗 ---
    try {
        unsafeWindow.alert = function() { return true; };
        unsafeWindow.confirm = function() { return true; };
        window.alert = unsafeWindow.alert;
        window.confirm = unsafeWindow.confirm;
    } catch(e) {}

    // --- 配置 ---
    const CONFIG = {
        scanInterval: 1000,
        clickDelay: 1500,
        nextPageDelay: 3000,
        cooldownAfterExam: 5000,
        clickLockTime: 10000,
        submitFreezeTime: 15000,
        flipPageWait: 6000 // 翻页后等待6秒加载
    };

    // --- 安全初始化 ---
    if (GM_getValue('gx_answer_queue', []).length === 0) {
        if (GM_getValue('gx_loop_active', false)) {
            console.log("🛑 [v36.0] 队列为空，安全停止。");
            GM_setValue('gx_loop_active', false);
            GM_setValue('gx_exam_status', 'ready');
        }
    }

    // --- 全局循环 ---
    setInterval(globalHeartbeat, CONFIG.scanInterval);

    function globalHeartbeat() {
        const url = window.location.href;
        const now = Date.now();
        
        // 1. 列表页 (MainPage)
        if ((url.includes("MainPage") || url.includes("menu=")) && window.self === window.top) {
            ensurePanel("list");
            if (GM_getValue('gx_loop_active', false)) {
                const q = GM_getValue('gx_answer_queue', []);
                if (q.length === 0) {
                    updateStat("🛑 答案耗尽，停止");
                    GM_setValue('gx_loop_active', false);
                    return;
                }
                // 全局锁
                if (now < GM_getValue('gx_global_lock_until', 0)) {
                    const wait = Math.ceil((GM_getValue('gx_global_lock_until', 0) - now) / 1000);
                    updateStat(`🍵 翻页/休息中... ${wait}s`);
                    return; 
                }
                // 状态检查
                const status = GM_getValue('gx_exam_status', 'ready');
                if (status === 'answering') {
                    // 超时保护：如果15秒没反应，重置状态
                    if (now - GM_getValue('gx_last_click_time', 0) > 15000) {
                         GM_setValue('gx_exam_status', 'ready');
                    } else {
                         updateStat("⏳ 等待答题窗口...");
                         return;
                    }
                }
                listPageLogic();
            }
        }
        // 2. 交卷成功页
        else if (url.includes("ExamMessage") || (document.body.innerText.includes("交卷成功") && !hasOptions(document))) {
            updateStat("✅ 交卷成功，关闭中...");
            GM_setValue('gx_submit_freeze_until', 0); 
            GM_setValue('gx_global_lock_until', Date.now() + CONFIG.cooldownAfterExam);

            const processed = GM_getValue('gx_msg_processed_flag', 0);
            if (Date.now() - processed > 2000) {
                let currentIdx = GM_getValue('gx_current_btn_index', 0);
                GM_setValue('gx_current_btn_index', currentIdx + 1); 
                GM_setValue('gx_exam_status', 'ready'); 
                GM_setValue('gx_msg_processed_flag', Date.now());
            }
            const closeBtn = findBtnByText(document, ["关 闭", "关闭", "Close"]);
            if (closeBtn) closeBtn.click();
            setTimeout(() => { window.close(); }, 800);
        }
        // 3. 答题页
        else if (url.includes("Exam") || url.includes("Paper") || url.includes("chk")) {
            if (window.self === window.top) ensurePanel("exam");

            const freezeUntil = GM_getValue('gx_submit_freeze_until', 0);
            if (now < freezeUntil) {
                updateStat("🥶 交卷冻结中(勿动)...");
                return;
            }
            if (GM_getValue('gx_force_wait', false)) {
                if (now < GM_getValue('gx_wait_until', 0)) return;
                GM_setValue('gx_force_wait', false);
            }

            let questionDoc = document;
            try {
                if (window.frames['mainFrame'] && window.frames['mainFrame'].document) {
                    questionDoc = window.frames['mainFrame'].document;
                }
            } catch(e){}

            if (hasOptions(questionDoc)) {
                const queue = GM_getValue('gx_answer_queue', []);
                if (queue.length > 0) {
                    examPageLogic(queue, questionDoc);
                } else {
                    crossFrameSubmit();
                }
            } 
            else if (isResultPage(questionDoc)) {
                if (window.self === window.top || window.parent === window.self) {
                    GM_setValue('gx_global_lock_until', Date.now() + CONFIG.cooldownAfterExam);
                    closeAndNext();
                }
            }
        }
    }

    // ==========================================
    //            答题与指纹逻辑
    // ==========================================
    function getPageSignature(doc) {
        return (doc.body.innerText || "").replace(/\s+/g, "").substring(0, 100);
    }

    function examPageLogic(queue, doc) {
        const currentSig = getPageSignature(doc);
        const lastSig = GM_getValue('gx_last_page_signature', '');

        if (currentSig === lastSig && currentSig.length > 10) {
            if (Date.now() > GM_getValue('gx_submit_freeze_until', 0)) {
                updateStat("🛑 等待页面刷新...");
            }
            if (!clickNext(doc)) crossFrameSubmit();
            return;
        }

        const currentAns = queue[0];
        const clicked = clickSimple(doc, currentAns);
        
        if (clicked) {
            GM_setValue('gx_last_page_signature', currentSig);
            const qNow = GM_getValue('gx_answer_queue', []);
            if (qNow.length > 0) {
                qNow.shift();
                GM_setValue('gx_answer_queue', qNow);
            }
            updateStat(`👌 已选 ${currentAns}，等待...`);
            GM_setValue('gx_force_wait', true);
            GM_setValue('gx_wait_until', Date.now() + CONFIG.clickDelay);

            setTimeout(() => {
                if (clickNext(doc)) {
                    GM_setValue('gx_force_wait', true);
                    GM_setValue('gx_wait_until', Date.now() + CONFIG.nextPageDelay);
                    updateStat("📄 下一题...");
                } else {
                    crossFrameSubmit();
                }
            }, CONFIG.clickDelay);
        }
    }

    function clickSimple(doc, ans) {
        ans = ans.toUpperCase().replace(/√|对|正确|是/g, 'A').replace(/×|错|错误|否/g, 'B');
        const els = doc.querySelectorAll('label, span, div, p, td, b, font');
        for (let el of els) {
            let text = (el.innerText || "").replace(/\s/g, "");
            if (text === `○${ans}` || text === `(${ans})` || text.indexOf(`${ans}、`) === 0 || text.indexOf(`${ans}.`) === 0 || text === ans) {
                if (el.offsetParent !== null) { el.click(); const r = el.querySelector('input'); if(r) r.click(); return true; }
            }
            if (ans === 'A' && (text.includes("对") || text.includes("正确") || text.includes("√"))) {
                if (text.length < 10 && el.offsetParent !== null) { el.click(); const r = el.querySelector('input'); if(r) r.click(); return true; }
            }
            if (ans === 'B' && (text.includes("错") || text.includes("错误") || text.includes("×"))) {
                if (text.length < 10 && el.offsetParent !== null) { el.click(); const r = el.querySelector('input'); if(r) r.click(); return true; }
            }
        }
        return false;
    }

    function crossFrameSubmit() {
        console.log("📡 [v36.0] 尝试交卷...");
        if (Date.now() < GM_getValue('gx_submit_freeze_until', 0)) return false;

        const targets = [];
        if (window.top && window.top.frames && window.top.frames.length > 0) {
            try { targets.push(window.top.frames[0]); } catch(e){}
        }
        try { if(window.frames['topFrame']) targets.push(window.frames['topFrame']); } catch(e){}
        targets.push(window);
        try { if(window.frames['mainFrame']) targets.push(window.frames['mainFrame']); } catch(e){}
        
        let submitted = false;
        for (let win of targets) {
            try {
                const doc = win.document;
                if (!doc) continue;
                const imgs = doc.querySelectorAll('img, input[type="image"]');
                for (let img of imgs) {
                    const src = (img.src || "").toLowerCase();
                    const alt = (img.alt || "").toLowerCase();
                    const parentHtml = img.parentElement ? img.parentElement.outerHTML.toLowerCase() : "";
                    if (src.includes('jiaojuan') || src.includes('submit') || src.includes('save') || 
                        alt.includes('交卷') || parentHtml.includes('submit')) {
                        img.click();
                        if (img.parentElement && img.parentElement.tagName === 'A') img.parentElement.click();
                        submitted = true; break;
                    }
                }
                if(submitted) break;
                const els = doc.querySelectorAll('a, button, div, span, b');
                for (let el of els) {
                    if (el.offsetParent === null) continue; 
                    const txt = (el.innerText || el.value || "").replace(/\s/g, "");
                    if ((txt.includes("交卷") || txt.includes("提交")) && txt.length < 8) {
                        el.click();
                        submitted = true; break;
                    }
                }
                if(submitted) break;
            } catch (e) {}
        }

        if (submitted) {
            GM_setValue('gx_submit_freeze_until', Date.now() + CONFIG.submitFreezeTime);
            updateStat("🧊 已点交卷，冻结15秒...");
            setTimeout(handleModalConfirm, 200);
            return true;
        }
        return false;
    }

    function clickNext(doc) {
        const nextBtn = findBtnByText(doc, ["下一题", "Next", "下题"]);
        if (nextBtn) { nextBtn.click(); return true; }
        const idBtn = doc.querySelector('[id*="Next"], [id*="next"]');
        if (idBtn) { idBtn.click(); return true; }
        return false;
    }

    function findBtnByText(doc, texts) {
        const els = doc.querySelectorAll('a, button, input[type="button"], span, div.btn');
        for (let el of els) {
            const t = (el.innerText || el.value || "").trim();
            for (let key of texts) if (t.includes(key)) return el;
        }
        return null;
    }
    
    function handleModalConfirm() {
        const targets = [window];
        if(window.top && window.top.frames) {
            for(let i=0; i<window.top.frames.length; i++) {
                try{ targets.push(window.top.frames[i]); }catch(e){}
            }
        }
        for (let win of targets) {
            try {
                const btns = win.document.querySelectorAll('a, button, div.ui-dialog-button, input, span');
                for (let btn of btns) {
                    const t = (btn.innerText || btn.value || "").replace(/\s/g, "");
                    if (t === "确定" || t === "是" || t === "Yes" || t === "OK") { 
                        if (btn.offsetParent) btn.click();
                    }
                }
            } catch(e) {}
        }
    }

    // ==========================================
    //            列表页 + 翻页逻辑 (v36修复)
    // ==========================================
    function listPageLogic() {
        const btns = scanForPracticeButtons();
        let targetIdx = GM_getValue('gx_current_btn_index', 0);
        
        // 1. 如果当前页还有未做的练习
        if (targetIdx < btns.length) {
            const targetBtn = btns[targetIdx];
            targetBtn.style.border = "4px solid red";
            targetBtn.scrollIntoView({behavior: "smooth", block: "center"});

            GM_setValue('gx_exam_status', 'answering');
            GM_setValue('gx_last_click_time', Date.now());
            GM_setValue('gx_global_lock_until', Date.now() + CONFIG.clickLockTime);
            GM_setValue('gx_submit_freeze_until', 0);
            GM_setValue('gx_last_page_signature', '');

            updateStat(`🖱️ 开启第 ${targetIdx+1} 个课程...`);
            setTimeout(() => {
                const evt = document.createEvent("MouseEvents");
                evt.initEvent("click", true, true);
                targetBtn.dispatchEvent(evt);
                targetBtn.click();
                setTimeout(handleModalConfirm, 500);
            }, 300);
            return;
        }

        // 2. 当前页做完了，寻找下一页
        console.log("📄 当前页完成，寻找下一页...");
        updateStat("📄 本页完成，尝试翻页...");
        
        const flipped = tryClickNextPage();
        
        if (flipped) {
            GM_setValue('gx_current_btn_index', 0); // 重置索引
            GM_setValue('gx_global_lock_until', Date.now() + CONFIG.flipPageWait); // 等待加载
            console.log("✅ 翻页成功，进入等待...");
        } else {
            // 如果真的找不到，就停止
            GM_setValue('gx_loop_active', false);
            alert("✅ 全部练习已完成！(未找到下一页)");
        }
    }

    function tryClickNextPage() {
        // v36.0 修复：遍历所有 iframe 寻找按钮
        let docs = [document];
        try { if(window.frames['mainFrame'] && window.frames['mainFrame'].document) docs.push(window.frames['mainFrame'].document); } catch(e){}
        try {
            const frames = document.querySelectorAll('iframe');
            frames.forEach(f => { try { if(f.contentDocument) docs.push(f.contentDocument); } catch(e){} });
        } catch(e){}

        for (let doc of docs) {
            if(!doc) continue;
            
            // 策略 A: 直接通过 ID 寻找 (根据你的截图 PageSplit1_BtnNext)
            // 这是最准确的方法
            const specificIdBtn = doc.getElementById("PageSplit1_BtnNext");
            if (specificIdBtn) {
                console.log("🎯 [v36.0] 通过ID找到翻页按钮:", specificIdBtn);
                specificIdBtn.click();
                // 如果是 asp.net 的 javascript 链接，也尝试跳转
                const href = specificIdBtn.getAttribute('href');
                if (href && href.includes('__doPostBack')) {
                    const win = doc.defaultView || doc.parentWindow || window;
                    win.eval(href); // 触发 ASP.NET 回传
                }
                return true;
            }

            // 策略 B: 文本匹配 (备用)
            const candidates = doc.querySelectorAll('a, input[type="button"], button, span');
            for (let el of candidates) {
                if (el.offsetParent === null) continue; // 必须可见
                const txt = (el.innerText || el.value || "").trim().replace(/\s/g, "");
                if (txt === "下一页" || txt === "下页" || txt === "Next" || txt === ">") {
                    console.log("👉 [v36.0] 通过文本找到翻页按钮:", el);
                    el.click();
                    return true;
                }
            }
        }
        return false;
    }

    function scanForPracticeButtons() {
        // 扫描主窗口和 iframe 中的练习按钮
        let candidates = Array.from(document.querySelectorAll('a.btn_4, input[type="button"], a, button, div.btn'));
        const frames = document.querySelectorAll('iframe');
        for(let f of frames) {
            try { if(f.contentDocument) candidates = candidates.concat(Array.from(f.contentDocument.querySelectorAll('a.btn_4, input[type="button"], a, button, div.btn'))); } catch(e){}
        }
        
        // 增加对 mainFrame 的显式检查
        try {
             if(window.frames['mainFrame'] && window.frames['mainFrame'].document) {
                 candidates = candidates.concat(Array.from(window.frames['mainFrame'].document.querySelectorAll('a.btn_4, input[type="button"], a, button, div.btn')));
             }
        } catch(e){}

        const results = [];
        for (let el of candidates) {
            const txt = (el.innerText || el.value || "").replace(/\s+/g, "");
            if (txt === "参加练习" || txt === "进入练习" || txt === "重做") {
                if (el.offsetParent !== null) results.push(el);
            }
        }
        return results;
    }

    function closeAndNext() {
        GM_setValue('gx_global_lock_until', Date.now() + CONFIG.cooldownAfterExam);
        let currentIdx = GM_getValue('gx_current_btn_index', 0);
        GM_setValue('gx_current_btn_index', currentIdx + 1);
        GM_setValue('gx_exam_status', 'ready');
        window.close();
    }

    function isResultPage(doc) {
        const text = doc.body.innerText;
        return (text.includes("得分") || text.includes("成绩")) && doc.querySelectorAll('input[type="radio"]').length === 0;
    }

    function hasOptions(doc) {
        return doc.body.innerText.includes("A、") || doc.body.innerText.includes("A.") || doc.querySelectorAll('input[type="radio"]').length > 0;
    }

    function updateStat(msg) {
        const el = document.getElementById('gx_stat');
        if(el) el.innerText = msg;
        const el2 = document.getElementById('gx_exam_stat');
        if(el2) el2.innerText = msg;
    }

    function ensurePanel(type) {
        const id = 'gx_panel_' + type;
        if (document.getElementById(id)) return;
        const div = document.createElement('div');
        div.id = id;
        
        if (type === 'list') {
            div.style.cssText = `position:fixed; top:10px; right:10px; width:260px; background:#f0f9eb; border:2px solid #67c23a; z-index:999999; padding:10px; font-size:13px; box-shadow:0 0 15px rgba(0,0,0,0.3); border-radius: 8px; font-family: "Microsoft YaHei", sans-serif;`;
            div.innerHTML = `
                <div style="font-weight:bold; color:#67c23a; margin-bottom:5px; text-align:center;">🎮 v36.0 翻页修复版</div>
                <textarea id="gx_inp" placeholder="粘贴答案..." style="width:100%; height:100px; margin-top:5px; border:1px solid #ccc; padding:5px; font-family:monospace;"></textarea>
                <div style="margin-top:8px; display:flex; gap:5px;">
                    <button id="gx_start" style="flex:2; background:#67c23a; color:white; border:none; padding:6px; cursor:pointer; border-radius:4px; font-weight:bold;">启动</button>
                    <button id="gx_reset" style="flex:1; background:#909399; color:white; border:none; padding:6px; cursor:pointer; border-radius:4px;">强制停止</button>
                </div>
                <div id="gx_stat" style="margin-top:8px; color:#606266; text-align:center;">系统就绪</div>
                <div style="font-size:11px; color:#999; margin-top:5px; border-top:1px dashed #ccc; padding-top:3px;">
                    剩余: <b id="gx_cnt" style="color:#f56c6c">0</b> | 进度: <b id="gx_idx">0</b>
                </div>
            `;
            document.body.appendChild(div);
            
            document.getElementById('gx_start').onclick = () => {
                let v = document.getElementById('gx_inp').value;
                if(v) {
                    v = v.replace(/正确|是|√|对/g, 'A').replace(/错误|否|×|错/g, 'B');
                    const q = v.match(/[A-E]/gi);
                    if(q && q.length > 0) {
                        GM_setValue('gx_answer_queue', q);
                        GM_setValue('gx_loop_active', true);
                        GM_setValue('gx_exam_status', 'ready');
                        GM_setValue('gx_force_wait', false);
                        GM_setValue('gx_global_lock_until', 0);
                        GM_setValue('gx_submit_freeze_until', 0);
                        GM_setValue('gx_last_page_signature', '');
                        GM_setValue('gx_current_btn_index', 0); 
                        updateStat("🚀 启动中...");
                    } else {
                        alert("❌ 格式错误");
                    }
                } else {
                    alert("❌ 请先粘贴答案");
                }
            };
            document.getElementById('gx_reset').onclick = () => {
                GM_setValue('gx_loop_active', false);
                GM_setValue('gx_answer_queue', []);
                GM_setValue('gx_current_btn_index', 0);
                GM_setValue('gx_exam_status', 'ready');
                GM_setValue('gx_global_lock_until', 0);
                GM_setValue('gx_submit_freeze_until', 0);
                GM_setValue('gx_last_page_signature', '');
                updateStat("🛑 已强制停止");
            };
            setInterval(()=>{
                const c = document.getElementById('gx_cnt');
                if(c) c.innerText = GM_getValue('gx_answer_queue', []).length;
                const i = document.getElementById('gx_idx');
                if(i) i.innerText = GM_getValue('gx_current_btn_index', 0) + 1;
            }, 1000);
        } else {
            div.style.cssText = `position:fixed; top:0; left:50%; transform:translateX(-50%); width:220px; background:#e6a23c; color:white; z-index:999999; padding:6px 15px; text-align:center; font-size:13px; border-radius:0 0 8px 8px; box-shadow:0 2px 10px rgba(0,0,0,0.2); font-weight:bold;`;
            div.innerHTML = `<div>⚡ 答题助手 v36.0</div><div id="gx_exam_stat" style="font-size:11px; font-weight:normal; margin-top:2px;">...</div>`;
            document.body.appendChild(div);
        }
    }
})();