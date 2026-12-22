    const POC_CAT_NAME = {
      rce: '远程命令执行', deserialization: '反序列化', 'file-upload': '文件上传 getshell',
      sqli: 'SQL 注入', unauthorized: '未授权访问', 'auth-bypass': '认证绕过 / 越权',
      'weak-password': '弱口令 / 爆破', ssrf: 'SSRF', xxe: 'XXE',
      'path-traversal': '目录穿越 / 任意文件读', 'info-leak': '信息泄露',
      privesc: '提权 / 横向', tunnel: '隧道 / 代理', other: '其它',
    }
    const POC_CAT_ORDER = Object.keys(POC_CAT_NAME)
    /* 角色 code → 中文（报告/知识库都要标"谁发现的"） */
    /** @type {Partial<Record<string, string>>} */
    const ROLE_LABEL = {
      plan: '主会话（指挥）', recon: '信息收集', assess: '资产梳理',
      'vuln-scan': '漏洞发现', exploit: '漏洞利用', internal: '内网渗透',
    }

    /** @param {unknown} s */
    const fmt = (s) => (s ? String(s).replace('T', ' ').slice(0, 16) : '—')
    /** @type {Map<string, string | null>} */
    const shotCache = new Map()
    /** @type {Map<string, Promise<void>>} */
    const shotLoading = new Map()
    /* 第 4 轮 P2：读取失败单独记，不再把空串当成功缓存，导致图永远刷不出来。 */
    const shotFailed = new Set()
    const notifyShotSubs = () => {
      const snap = Object.assign({}, ui)
      for (const f of Array.from(subs)) {
        try { f(snap) } catch { /* ignore subscriber errors */ }
      }
    }
    /** @param {string} eng @param {string} id */
    const shotSrc = (eng, id) => (shotCache.has(eng + ':' + id) ? shotCache.get(eng + ':' + id) : null)
    /** @param {string} eng @param {string} id */
    const loadShot = (eng, id) => {
      const key = eng + ':' + id
      if (shotCache.has(key) || shotLoading.has(key)) return
      const p = api({ op: 'shotData', engagement: eng, id: id }).then((r) => {
        if (!r || r.ok === false || !r.base64) {
          /* 失败缓存 null（不是 ''），并标 failed，渲染占位、可手动重试。 */
          shotCache.set(key, null)
          shotFailed.add(key)
          shotLoading.delete(key)
          notifyShotSubs()
          return
        }
        shotCache.set(key, 'data:' + (r.mime || 'image/png') + ';base64,' + r.base64)
        shotFailed.delete(key)
        shotLoading.delete(key)
        notifyShotSubs()
      }).catch(() => {
        shotCache.set(key, null)
        shotFailed.add(key)
        shotLoading.delete(key)
        notifyShotSubs()
      })
      shotLoading.set(key, p)
    }
    /** @type {Record<string, string>} */
    const SHOT_KIND = { screenshot: '现场截图', card: '记录生成的证据摘录' }
    /** @param {{eng: string, shot: RtShot, height?: number}} props */
    const ShotImage = ({ eng, shot, height }) => {
      const [zoom, setZoom] = React.useState(false)
      const key = eng + ':' + shot.id
      const src = shotSrc(eng, shot.id)
      const failed = shotFailed.has(key)
      /* 失败时不再自动重发（否则与缓存守卫打架），只在真正没加载过且没失败时拉取。 */
      if (src === null && !failed) { loadShot(eng, shot.id); }
      const card = shot.kind === 'card'
      const retry = () => { shotFailed.delete(key); shotCache.delete(key); loadShot(eng, shot.id) }
      return h('div', { className: 'rt-shot' },
        src === null
          ? (failed
            ? h('div', { className: 'rt-shot-thumb rt-shot-fail', style: { height: (height || 96) + 'px' } },
                '截图丢失',
                h('button', { className: 'rt-btn', style: { marginLeft: 8 }, onClick: retry }, '重试'))
            : h('div', { className: 'rt-shot-thumb rt-shot-loading', style: { height: (height || 96) + 'px' } }, '载入中…'))
          : h('img', {
              className: 'rt-shot-thumb', src: src, alt: shot.label || ('证据 ' + shot.id),
              style: { height: (height || 96) + 'px', cursor: 'zoom-in' },
              onClick: () => setZoom(true),
            }),
        h('div', { className: 'rt-shot-cap' },
          h('span', { className: 'rt-tag ' + (card ? 'rt-tag-warn' : 'rt-tag-live'), title: card
            ? '由当日记录生成的证据摘录，不是现场截图 —— 报告里同样会标注'
            : '现场截图' }, SHOT_KIND[shot.kind] || shot.kind || '证据'),
          h('span', { className: 'rt-shot-label', title: shot.label || shot.note || '' },
            shot.label || shot.target || ('#' + shot.id))),
        zoom
          ? h('div', { className: 'rt-shot-zoom', onClick: () => setZoom(false) },
              h('img', { src: src, alt: shot.label || '' }),
              h('div', { className: 'rt-shot-zoom-cap' }, (shot.label || shot.target || '')
                + (card ? '　·　由当日记录生成（非现场截图）' : '')
                + (shot.captured_at ? '　·　' + fmt(shot.captured_at) : '')
                + '　·　点击任意处关闭'))
          : null)
    }
    /** @param {{eng: string, shots?: RtShot[], total?: number, title?: string}} props */
    const ShotStrip = ({ eng, shots, total, title }) => {
      const list = shots || []
      if (list.length === 0) return null
      return h('div', { className: 'rt-shots' },
        h('div', { className: 'rt-shots-head' },
          h('b', null, title || '证据截图'),
          h('span', { className: 'rt-shots-n' }, '显示 ' + list.length + ' 张'
            + (total && total > list.length ? '（该得分点共 ' + total + ' 张，取代表图）' : ''))),
        h('div', { className: 'rt-shot-row' }, list.map((sh) => h(ShotImage, { key: 'sh' + sh.id, eng: eng, shot: sh }))))
    }
    /** 发现时间在列表里只留「月-日 时:分」：整行宽度紧张，完整时间进悬浮提示 */
    /** @param {unknown} s */
    const fmtShort = (s) => {
      const t = String(s || '').replace('T', ' ')
      return t.length >= 16 ? t.slice(5, 16) : (t || '—')
    }
    /** @param {unknown} p */
    const provLabel = (p) => (p === 'passive' ? '被动' : p === 'active' ? '主动' : '未知')

    /**
     * 给「可点击但不是 <button>」的元素补上键盘可达性，返回可直接展开进 props 的对象。
     *
     * 为什么需要：面板里大量用 div/span 当按钮（表格行、页签、结论条、C 段条目…），
     * 它们鼠标能点、键盘完全够不着 —— 而这类元素此前有 16 处是各写各的，
     * 写法还不一致（有的只有 role、有的漏了 Space 键）。
     * 统一到一个工厂后，新增可点击元素只要 `...clickable(fn, { label })` 就有完整语义。
     *
     * 注意：**不要**用它包真正的 `<button>`（原生按钮自带全部语义）。
     * @param onActivate - 激活回调（鼠标点击 / Enter / Space 都走它）。
     * @param options - `{ label?, expanded? }`：label 进 aria-label，expanded 进 aria-expanded。
     * @returns props 片段：role / tabIndex / onClick / onKeyDown / aria-*
     */
    /** @param {(event?: RtEvent) => void} onActivate @param {{label?: string, expanded?: boolean}} [options] */
    const clickable = (onActivate, options = {}) => {
      /** @type {Record<string, unknown>} */
      const props = {
        role: 'button',
        tabIndex: 0,
        onClick: onActivate,
        onKeyDown: (/** @type {RtEvent} */ e) => {
          /* Enter 与 Space 是按钮的标准激活键；Space 还要阻止页面滚动 */
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onActivate(e)
          }
        },
      }
      if (options.label !== undefined) props['aria-label'] = String(options.label)
      if (options.expanded !== undefined) props['aria-expanded'] = options.expanded ? 'true' : 'false'
      return props
    }

    /**
     * 复制文本到剪贴板，**返回真实的成功与否**。
     *
     * clipboard API 在非安全上下文（http + 非 localhost）、页面失焦、权限被拒时都会
     * 返回被拒绝的 Promise —— 同步 try/catch 抓不到，于是界面会显示"已复制"而剪贴板是空的。
     * 这里 await 真实结果，并在不可用时退回 execCommand('copy')（老浏览器/非安全上下文仍可用）。
     * @param text - 要复制的文本。
     * @returns Promise<boolean>
     */
    /** @param {unknown} text @returns {Promise<boolean>} */
    const copyText = async (text) => {
      const value = text === undefined || text === null ? '' : String(text)
      if (value === '') return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch (e) { /* 落到下面的兜底方案 */ }
      /* 兜底：临时 textarea + execCommand —— 非安全上下文里唯一还能用的办法 */
      try {
        const ta = document.createElement('textarea')
        ta.value = value
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.left = '-9999px'
        document.body.appendChild(ta)
        ta.select()
        const okFlag = document.execCommand('copy')
        document.body.removeChild(ta)
        return okFlag === true
      } catch (e) { return false }
    }

    /**
     * 复制并给出**如实**的界面反馈（成功/失败文案统一）。
     * @param text - 要复制的文本。
     * @param label - 成功时提示里显示的名字。
     * @param onResult - 可选回调：`(ok, message) => void`；不传时返回 Promise<boolean>。
     */
    /** @param {unknown} text @param {string} label @param {((ok: boolean, message: string) => void) | undefined} onResult */
    const copyWithFeedback = async (text, label, onResult) => {
      const okFlag = await copyText(text)
      const message = okFlag ? '已复制：' + label : '复制失败（浏览器未授权剪贴板）—— 请手动选中文本复制'
      if (typeof onResult === 'function') onResult(okFlag, message)
      return okFlag
    }

    /** @param {{p?: string}} props */
    function ProvTag(props) {
      if (!props.p) return h('span', { className: 'rt-tag' }, '未知')
      return h('span', { className: 'rt-tag rt-tag-' + props.p }, provLabel(props.p))
    }

    /** @type {Record<string, string>} */
    /** @type {Partial<Record<string, string>>} */
    const TEST_LABEL = { untested: '未测试', testing: '测试中', tested: '已测试', blocked: '被封禁', abandoned: '已放弃', no_surface: '无攻击面' }
    /** @type {Record<string, string>} */
    const PRI_LABEL = { high: '高', medium: '中', low: '低' }

    /** 资产易打性徽章。 */
    /** @param {{p?: string, title?: string}} props */
    function PriTag(props) {
      if (!props.p) return h('span', { className: 'rt-tag' }, '未评')
      return h('span', { className: 'rt-pri rt-pri-' + props.p, title: props.title || '' }, PRI_LABEL[props.p] || props.p)
    }

    /** 资产测试状态徽章。 */
    /** @param {{s?: string}} props */
    function TestTag(props) {
      const st = props.s || 'untested'
      return h('span', { className: 'rt-test rt-test-' + st }, TEST_LABEL[st] || st)
    }

    /* ---------------------------------------------------------- 主动扫描 */
    /**
     * 扫描条：TCP connect 探测，结果直接写进资产库（asset + port，provenance=active）。
     * 内外网一视同仁：扫哪里由使用者决定；只保留目标数/端口数/并发上限。
     */
    /** @param {{engagement?: string, onDone?: () => void}} props */
    function ScanBar(props) {
      const eng = props.engagement
      const [targets, setTargets] = React.useState('127.0.0.1')
      const [ports, setPorts] = React.useState('21,22,80,135,443,445,1433,3306,3389,6379,8080')
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const run = () => {
        if (!eng) { setMsg({ err: '先选一个靶标' }); return }
        setBusy(true); setMsg(null)
        api({ op: 'probeTargets', engagement: eng, targets, ports, timeout: 600 })
          .then((r) => {
            setBusy(false)
            if (!r || r.ok === false) { setMsg({ err: (r && r.error) || '扫描失败' }); return }
            const st = r.stats || {}
            const landed = r.persisted ? r.persisted.ports : 0
            setMsg({ ok: '探测 ' + (st.probes || 0) + ' 次 · 开放 ' + (st.open || 0) + ' · 落库 ' + landed + ' 个端口（' + (st.ms || 0) + 'ms）' })
            if (props.onDone) props.onDone()
          }, (e) => { setBusy(false); setMsg({ err: String((e && e.message) || e) }) })
      }
      return h('div', { className: 'rt-toolbar rt-scanbar' },
        h('span', { style: { fontWeight: 600 } }, '主动扫描'),
        h('input', {
          className: 'rt-input', style: { flex: '1 1 140px' }, placeholder: '目标：IP / CIDR / 域名',
          value: targets, onChange: (/** @type {RtEvent} */ e) => setTargets(e.target.value),
          onKeyDown: (/** @type {RtEvent} */ e) => { if (e.key === 'Enter') run() },
        }),
        h('input', {
          className: 'rt-input', style: { flex: '0 1 200px' }, placeholder: '端口：80,443 或 1-1024',
          value: ports, onChange: (/** @type {RtEvent} */ e) => setPorts(e.target.value),
          onKeyDown: (/** @type {RtEvent} */ e) => { if (e.key === 'Enter') run() },
        }),
        h('button', { className: 'rt-btn rt-btn-primary', disabled: busy, onClick: run }, busy ? '扫描中…' : '扫描'),
        msg ? h('span', { className: 'rt-tag' + (msg.err ? ' rt-tag-warn' : ' rt-tag-live'), title: msg.err || msg.ok }, msg.err || msg.ok) : null)
    }

    /* ---------------------------------------------------------- 资产测绘 */
    /** @param {{engagement?: string, snapshot?: RtAssetSnapshot, refreshKey?: number, onRefresh?: () => void, onData?: () => void}} props */
