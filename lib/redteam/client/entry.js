    function Panel(props) {
      /* embedded：嵌在 purge-ultra 外层 dock 里时，不再自带收起/全面浏览/拖拽条，避免与外层按钮重叠 */
      const embedded = !!(props && props.embedded)
      const st = useUI()
      const [engagements, setEngagements] = /** @type {RtStateTuple<RtEngagement[]>} */ (React.useState([]))
      const [eng, setEng] = React.useState(null)
      const [snapshot, setSnapshot] = React.useState(null)
      const [err, setErr] = React.useState(null)
      const [newName, setNewName] = React.useState('')
      const [geom, setGeom] = React.useState(loadRtGeom)
      const [creating, setCreating] = React.useState(false)
      const [refreshKey, setRefreshKey] = React.useState(0)
      const [digest, setDigest] = React.useState(null)
      const [digestWarning, setDigestWarning] = React.useState(null)
      const [seen, setSeen] = React.useState(null)

      React.useEffect(() => {
        if (embedded) return undefined
        try { window.localStorage.setItem(RT_GEOM_KEY, JSON.stringify(geom)) } catch (e) { /* 隐私模式 */ }
      }, [geom, embedded])
      React.useEffect(() => {
        if (embedded) return undefined
        const onResize = () => setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom(g))
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [embedded])

      /* 快照请求序号：快速切换靶标时，先发的请求可能后返回，把上一个靶标的资产
         盖到新靶标上（右侧表格显示错靶标）。每次发请求 +1，回来时对不上就丢弃。 */
      const snapSeq = React.useRef(0)
      /** @param {string | null | undefined} id */
      const loadSnapshot = (id) => {
        if (!id) { snapSeq.current += 1; setSnapshot(null); return }
        const seq = snapSeq.current + 1
        snapSeq.current = seq
        api({ op: 'snapshot', engagement: id }).then((r) => {
          if (seq !== snapSeq.current) return /* 过期响应：靶标已经换了 */
          if (!r || r.ok === false) { setErr((r && r.error) || '加载失败'); return }
          setErr(null)
          setSnapshot(r)
        }, (e) => {
          if (seq !== snapSeq.current) return
          setErr(String((e && e.message) || e))
        })
      }

      /* bootstrap 失败时**保留**原有靶标名册：以前无条件 setEngagements((b&&b.engagements)||[])，
         一次失败就把下拉清空，看着像"靶标全没了"。 */
      /** @param {RtApiResponse|null} b */
      const applyBootstrap = (b) => {
        if (!b || b.ok === false) {
          setErr((b && b.error) || '刷新靶标名册失败（已保留当前列表）')
          return false
        }
        setErr(null)
        setEngagements(b.engagements || [])
        return true
      }

      /** @param {string | undefined} selectId */
      const refreshList = (selectId) => {
        api({ op: 'bootstrap' }).then((b) => {
          if (!applyBootstrap(b)) { if (selectId) { setEng(selectId); loadSnapshot(selectId) } return }
          if (selectId) { setEng(selectId); loadSnapshot(selectId) }
        }, (e) => setErr(String((e && e.message) || e)))
      }

      React.useEffect(() => {
        api({ op: 'bootstrap' }).then((r) => {
          if (!r || r.ok === false) { setErr((r && r.error) || '无法连接资产库'); return }
          setEngagements(r.engagements || [])
          const id = r.current || (r.engagements && r.engagements[0] && r.engagements[0].id) || null
          if (id) { setEng(id); loadSnapshot(id) }
        }, (e) => setErr(String((e && e.message) || e)))
      }, [])

      /** @param {string} [nameArg] */
      const openEngagement = (nameArg) => {
        const name = String(nameArg || newName).trim()
        if (!name) return
        setCreating(true)
        api({ op: 'openEngagement', name: name }).then((r) => {
          setCreating(false)
          if (!r || r.ok === false) { setErr((r && r.error) || '创建失败'); return }
          setNewName('')
          refreshList(r.engagement && r.engagement.id)
        }, (e) => { setCreating(false); setErr(String((e && e.message) || e)) })
      }

      /** 刷新：重新拉取名册/快照，并让当前页签重新取数。 */
      const refreshAll = () => {
        setRefreshKey((/** @type {number} */ k) => k + 1)
        api({ op: 'bootstrap' }).then((b) => {
          /* 第 4 轮 P1：首次 bootstrap 失败时 eng 是 null，以前这里只重拉快照、不选靶标，
             点「刷新」永远停在错误页（唯一自救途径是重开客户端）。补一次自动选靶标。 */
          applyBootstrap(b)
          const id = eng || (b && b.current) || (b && b.engagements && b.engagements[0] && b.engagements[0].id) || null
          if (id) { if (!eng) setEng(id); loadSnapshot(id) }
        }, (e) => {
          /* 失败也要刷新当前靶标并如实报错（以前吞掉异常当成成功）。 */
          setErr(String((e && e.message) || e))
          if (eng) loadSnapshot(eng)
        })
      }

      /** @param {RtPanelPointerEvent} e @param {(event:PointerEvent)=>void} move */
      const trackPointer = (e, move) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }
      /** @param {RtPanelPointerEvent} e */
      const startDrag = (e) => {
        if (e.target && e.target.closest && e.target.closest('button,a,input,select,textarea,label')) return
        const sx = e.clientX
        const sy = e.clientY
        const ox = geom.x
        const oy = geom.y
        trackPointer(e, (ev) => setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom({ x: ox + (ev.clientX - sx), y: oy + (ev.clientY - sy), w: g.w, h: g.h })))
      }
      /** @param {RtPanelPointerEvent} e */
      const startResizeLeft = (e) => {
        const sx = e.clientX
        const ox = geom.x
        const ow = geom.w
        trackPointer(e, (ev) => {
          const dx = ev.clientX - sx
          setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom({ x: ox + dx, y: g.y, w: ow - dx, h: g.h }))
        })
      }
      /** @param {RtPanelPointerEvent} e */
      const startResizeRight = (e) => {
        const sx = e.clientX
        const ow = geom.w
        trackPointer(e, (ev) => setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom({ x: g.x, y: g.y, w: ow + (ev.clientX - sx), h: g.h })))
      }
      /** @param {RtPanelPointerEvent} e */
      const startResizeBottom = (e) => {
        const sy = e.clientY
        const oh = geom.h
        trackPointer(e, (ev) => setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom({ x: g.x, y: g.y, w: g.w, h: oh + (ev.clientY - sy) })))
      }
      /** @param {RtPanelPointerEvent} e */
      const startResizeCorner = (e) => {
        const sx = e.clientX
        const sy = e.clientY
        const ow = geom.w
        const oh = geom.h
        trackPointer(e, (ev) => setGeom((/** @type {RtDockGeom} */ g) => clampRtGeom({ x: g.x, y: g.y, w: ow + (ev.clientX - sx), h: oh + (ev.clientY - sy) })))
      }

      /* 切靶标：重新读该靶标的未读快照，并立刻取一次摘要 */
      React.useEffect(() => {
        setDigest(null)
        setDigestWarning(null)
        if (!eng) { setSeen(null); return undefined }
        setSeen(loadUnread(eng))
        let alive = true
        let digestInflight = false
        const tick = () => {
          if (digestInflight) return        /* 上一轮还没回来，跳过这一轮，别把请求堆起来 */
          digestInflight = true
          api({ op: 'consoleDigest', engagement: eng }).then((r) => {
            if (!alive) return
            if (r && r.ok !== false && r.sections) {
              setDigest(r.sections)
              setDigestWarning(r.degraded ? '部分未读摘要查询失败（' + (r.errors || []).join('、') + '），显示内容可能不完整。' : null)
            } else setDigestWarning('未读摘要暂时无法更新，正在等待重试。')
          }, () => { if (alive) setDigestWarning('未读摘要暂时无法更新，正在等待重试。') })
            .finally(() => { digestInflight = false })
        }
        tick()
        const timer = window.setInterval(tick, 25000)
        return () => { alive = false; window.clearInterval(timer) }
      }, [eng, refreshKey])

      /**
       * 打开某个页签 = 看过这个页签的内容：把当前摘要记成已读。
       * 没读过（第一次打开面板）不算新内容 —— 否则一进来满屏红点，反而看不出"哪里有新东西"。
       */
      const markTabSeen = React.useCallback(/** @param {string} tab */ (tab) => {
        if (!eng) return
        setSeen(/** @param {Record<string,RtUnreadEntry>|null} prev */ (prev) => {
          const base = prev || (() => {
            /** @type {Record<string,RtUnreadEntry>} */
            const fresh = {}
            for (const [k, v] of Object.entries((digest || {}))) fresh[k] = { count: Number(v.count || 0), at: v.at || null }
            return fresh
          })()
          const next = Object.assign({}, base)
          const cur = digest && /** @type {Record<string,RtUnreadEntry>} */ (digest)[tab]
          if (cur) next[tab] = { count: Number(cur.count || 0), at: cur.at || null }
          saveUnread(eng, next)
          return next
        })
      }, [eng, digest])

      /** @param {string} tab */
      const unreadOf = (tab) => {
        if (!eng || !digest) return false
        if (!seen) return false
        return digestHasNew(/** @type {Record<string,RtUnreadEntry>} */ (seen)[tab], /** @type {Record<string,RtUnreadEntry>} */ (digest)[tab])
      }

      const stats = (snapshot && snapshot.stats) || {}
      /* 十二个页签按「阶段」分成三组：仍然一屏全可见、点一次就到，
         只是多了分组标题，不再是一条 12 格的长条横着扫。 */
      /** @type {RtTabGroup[]} */
      const TAB_GROUPS = [
        ['环境与资产', [['assets', '资产测绘'], ['env', '环境适配'], ['agents', '智能体'], ['sessions', '会话隧道']]],
        ['战果与分析', [['findings', '漏洞战果'], ['chain', '攻击链'], ['scores', '得分目标'], ['report', '报告']]],
        ['协作与证据', [['knowledge', '知识库'], ['tasks', '任务协作'], ['evidence', '证据中心'], ['skills', '技能库']]],
      ]
      const tabs = /** @type {Array<[string,string]>} */ (TAB_GROUPS.reduce((acc, g) => acc.concat(g[1]), /** @type {Array<[string,string]>} */ ([])))
      const full = isFullWindow()
      const openFull = () => {
        try { window.open(window.location.href.split('#')[0] + '#redteam-full', '_blank', 'noopener') } catch (e) { setErr('无法打开新窗口：' + ((/** @type {{message?:string}|null} */ (e) && /** @type {{message?:string}} */ (e).message) || e)) }
      }
      const exitFull = () => {
        /* 优先关掉脚本打开的窗口；关不掉就退回带侧栏的普通界面 */
        try { window.close() } catch (e) { /* 非脚本打开的窗口无法关闭 */ }
        try {
          if (window.location.hash) {
            window.location.hash = ''
            window.location.reload()
          }
        } catch (e) { /* ignore */ }
      }
      React.useEffect(() => {
        if (!full) return undefined
        /** @param {KeyboardEvent} e */
        const onKey = (e) => { if (e.key === 'Escape') exitFull() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [full])

      let body
      if (err) body = h('div', { className: 'rt-err' }, err)
      /* 全局页：没有靶标也能看（知识库 / 环境适配 / 技能库 / 智能体概览） */
      else if (st.tab === 'knowledge') body = h(KnowledgeTab, { refreshKey: refreshKey })
      else if (st.tab === 'tasks') body = eng ? h(CoordinationTab, { engagement: eng, refreshKey: refreshKey }) : h('div',{className:'rt-empty'},'请先选择靶标查看任务协作记录')
      else if (st.tab === 'evidence') body = eng ? h(EvidenceTab, { engagement: eng, refreshKey: refreshKey }) : h('div',{className:'rt-empty'},'请先选择靶标查看证据记录')
      else if (st.tab === 'env') body = h(EnvTab, { refreshKey: refreshKey })
      else if (st.tab === 'skills') body = h(SkillsTab, { refreshKey: refreshKey })
      else if (st.tab === 'agents' || st.tab === 'prompts') body = h(AgentsTab, { engagement: eng, refreshKey: refreshKey })
      else if (!eng) {
        /* 空态按原型排两栏：左「还没有靶标」+ 三步引导，右虚线卡「新建演练靶标」。
           历史靶标下拉直接用已有 engagements，没有历史就不显示，不摆点了没反应的按钮。 */
        body = h('div', { className: 'rt-pane rt-empty2' },
          h('div', { className: 'rt-card rt-empty-l' },
            h('h4', null, '还没有靶标'),
            h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 2, lineHeight: 1.6 } },
              '输入攻防演练靶标单位名称，创建演练并开始资产测绘；创建后可按上方分组逐步查看资产、漏洞、攻击链和报告。'),
            h('ol', { className: 'rt-steps' },
              h('li', null, h('span', { className: 'rt-step-n' }, '1'), h('b', null, '新建靶标'), '：填写单位或目标名称，生成独立演练上下文。'),
              h('li', null, h('span', { className: 'rt-step-n' }, '2'), h('b', null, '资产测绘'), '：收集 C 段、资产、端口、指纹与存活状态。'),
              h('li', null, h('span', { className: 'rt-step-n' }, '3'), h('b', null, '沉淀战果'), '：在漏洞战果、攻击链、报告和证据中心留痕。'))),
          h('div', { className: 'rt-card rt-empty-r' },
            h('h5', { className: 'rt-newh' }, '新建演练靶标'),
            h('input', {
              className: 'rt-input', style: { width: '100%', boxSizing: 'border-box' }, placeholder: '例如：示例科技有限公司',
              value: newName, onChange: (/** @type {RtEvent} */ e) => setNewName(e.target.value),
              onKeyDown: (/** @type {RtEvent} */ e) => { if (e.key === 'Enter') openEngagement() },
            }),
            h('div', { className: 'rt-samples' },
              h('button', { type: 'button', className: 'rt-sample', onClick: () => setNewName('内部演示环境') }, '示例：内部演示环境'),
              h('button', { type: 'button', className: 'rt-sample', onClick: () => setNewName('授权测试站点') }, '示例：授权测试站点')),
            engagements.length
              ? h('select', {
                  className: 'rt-input', style: { width: '100%', marginTop: 8, boxSizing: 'border-box' },
                  value: '', onChange: (/** @type {RtEvent} */ e) => {
                    const v = e.target.value
                    if (!v) return
                    setEng(v)
                    loadSnapshot(v)
                    api({ op: 'activateEngagement', engagement: v }).catch(() => {})
                  },
                },
                  h('option', { value: '' }, '从历史靶标导入（' + engagements.length + '）'),
                  engagements.map((x) => h('option', { key: x.id, value: x.id }, x.name || x.id || '未命名')))
              : null,
            h('button', {
              type: 'button', className: 'rt-btn rt-btn-primary', style: { width: '100%', marginTop: 10 }, disabled: creating,
              onClick: () => openEngagement(),
            }, creating ? '创建中…' : '创建靶标')))
      } else if (st.tab === 'assets') body = h(AssetsTab, { engagement: eng, snapshot: snapshot, refreshKey: refreshKey, onRefresh: refreshAll, onData: () => loadSnapshot(eng) })
      else if (st.tab === 'testing') body = h(AssetsTab, { engagement: eng, snapshot: snapshot, refreshKey: refreshKey, onRefresh: refreshAll, onData: () => loadSnapshot(eng) })
      else if (st.tab === 'sessions') body = h(SessionTab, { engagement: eng, refreshKey: refreshKey })
      else if (st.tab === 'findings') body = h(FindingsTab, { engagement: eng, refreshKey: refreshKey })
      else if (st.tab === 'chain') body = h(ChainTab, { engagement: eng, refreshKey: refreshKey })
      else if (st.tab === 'report') body = h(ReportTab, { engagement: eng, refreshKey: refreshKey })
      else if (st.tab === 'attackfiles') body = h(FindingsTab, { engagement: eng, refreshKey: refreshKey })
      else if (st.tab === 'scores') body = h(ScoreTab, { engagement: eng, refreshKey: refreshKey })
      else body = h('div', { className: 'rt-empty' }, '未知页签')

      const shellProps = full
        ? { className: 'rt-full', style: { display: 'flex' } }
        : embedded
          ? { className: 'rt-dock rt-embedded', 'data-open': '1', style: { width: '100%', display: 'flex' } }
          : {
              className: 'rt-dock',
              'data-open': st.open ? '1' : '0',
              style: {
                left: geom.x + 'px',
                top: geom.y + 'px',
                right: 'auto',
                bottom: 'auto',
                width: geom.w + 'px',
                height: geom.h + 'px',
                display: st.open ? 'flex' : 'none',
              },
            }

      return h('div', shellProps,
        (full || embedded) ? null : h('div', { className: 'rt-grip', onPointerDown: startResizeLeft }),
        (full || embedded) ? null : h('div', { className: 'rt-resize-r', onPointerDown: startResizeRight }),
        (full || embedded) ? null : h('div', { className: 'rt-resize-b', onPointerDown: startResizeBottom }),
        (full || embedded) ? null : h('div', { className: 'rt-resize-c', onPointerDown: startResizeCorner }),
        h('div', { className: 'rt-head', onPointerDown: (full || embedded) ? undefined : startDrag },
          embedded ? null : h('div', { className: 'rt-title' }, h('span', { className: 'rt-dot' }),
            full ? '演练台 · 全面浏览' : '演练台',
            full ? h('span', { className: 'rt-tag', style: { marginLeft: 6 } }, '独立窗口') : null),
          h('select', {
            className: 'rt-input rt-eng-select',
            style: { maxWidth: embedded ? '340px' : '170px', minWidth: embedded ? '180px' : undefined, flex: embedded ? '0 1 340px' : undefined },
            value: eng || '',
            onChange: (/** @type {RtEvent} */ e) => {
              setEng(e.target.value)
              loadSnapshot(e.target.value)
              /* 同步「当前靶标」：原生 skill 目录按它解析技能根 */
              api({ op: 'activateEngagement', engagement: e.target.value }).catch(() => {})
            },
          },
            h('option', { value: '', disabled: true }, engagements.length ? '选择靶标' : '暂无靶标'),
            engagements.map((x) => h('option', { key: x.id, value: x.id }, x.name || x.id || '未命名')),
          ),
          h('div', { className: 'rt-spacer' }),
          embedded ? h('span', { className: 'rt-head-note' }, eng
            ? ('C 段 ' + (stats.segments || 0) + ' · 资产 ' + (stats.assets || 0) + '（存活 ' + (stats.liveAssets || 0) + '）· 漏洞 ' + (stats.vulns || 0))
            : '选择已有靶标，或在下方新建一个演练目标') : null,
          embedded ? null : h(VersionBar, null),
          full ? h('button', { className: 'rt-btn', onClick: exitFull }, '退出全面浏览') : null,
          embedded ? null : h('button', { className: 'rt-btn', onClick: refreshAll }, '刷新'),
          (full || embedded) ? null : h('button', { className: 'rt-btn', onClick: openFull }, '全面浏览'),
          (full || embedded) ? null : h('button', { className: 'rt-btn', onClick: () => setUI({ open: false }) }, '收起')),
        /* 页签栏用标准 tablist/tab 角色：读屏软件据此播报「第几个页签、是否选中」。
           键盘用户 Tab 进来后可用 Enter/Space 切换（由 clickable 提供）。 */
        h('div', { className: 'rt-tabs rt-tabs-grouped', role: 'tablist' }, TAB_GROUPS.map((grp) =>
          h('div', { className: 'rt-tgroup', key: grp[0], role: 'none' },
            h('div', { className: 'rt-tgroup-h', 'aria-hidden': 'true' }, grp[0]),
            h('div', { className: 'rt-tgroup-chips' }, grp[1].map((t) => {
              const activate = () => {
                markTabSeen(t[0])
                setUI({ tab: t[0] })
                /* 强制当前页重新取数，避免切页后仍显示上一页缓存视觉 */
                setRefreshKey((/** @type {number} */ k) => k + 1)
              }
              return h('div', Object.assign({}, clickable(activate, { label: t[1] }), {
                key: t[0], className: 'rt-tab' + (st.tab === t[0] ? ' on' : ''),
                role: 'tab',
                'aria-selected': st.tab === t[0] ? 'true' : 'false',
              }), t[1], unreadOf(t[0])
                /* 红点是纯视觉信息，给读屏软件一个文字替代 */
                ? h('span', { className: 'rt-tab-dot', 'aria-label': '有新内容' })
                : null)
            }))
          )
        )),
        digestWarning ? h('div', { className: 'rt-hint', role: 'status' }, digestWarning) : null,
        h('div', { className: 'rt-body', key: 'body-' + st.tab }, h(RtBoundary, { key: st.tab }, body)),
        h('div', { className: 'rt-foot' },
          [
            ['C段', String(stats.segments || 0)],
            ['资产', (stats.assets || 0) + '（存活 ' + (stats.liveAssets || 0) + '）'],
            ['端口', String(stats.openPorts || 0)],
            ['指纹', String(stats.fingerprints || 0)],
            ['漏洞', String(stats.vulns || 0)],
            ['被动/主动', (stats.passiveSignals || 0) + '/' + (stats.activeSignals || 0)],
          ].map((kv, i) => h('span', { key: 'f' + i, className: 'rt-foot-item' },
            h('i', { className: 'rt-foot-k' }, kv[0]), h('b', { className: 'rt-foot-v' }, kv[1]))),
          h('div', { className: 'rt-spacer' }),
          full ? h('span', { className: 'rt-foot-note' }, '按 Esc 或点右上角「退出全面浏览」回到带侧栏的界面') : null,
          h('span', { className: 'rt-foot-item rt-foot-db' }, h('b', { className: 'rt-foot-v' }, 'SQLite'),
            snapshot && snapshot.engagement ? ' · ' + snapshot.engagement.name : '')))
    }

    /* ---------------------------------------------------------- 入口按钮 */
    /** @param {RtWideProps} props */
    function SidebarButton(props) {
      const st = useUI()
      return h('button', {
        className: 'rt-icon-btn' + (st.open ? ' on' : ''),
        title: 'RedTeam 控制台（常驻右侧栏）',
        onClick: () => setUI({ open: !st.open }),
      }, h('span', { style: { fontSize: 14 } }, '⛨'), props.wide ? h('span', null, 'RedTeam') : null)
    }

    function HeaderButton() {
      const st = useUI()
      return h('button', {
        className: 'rt-hbtn' + (st.open ? ' on' : ''),
        title: 'RedTeam 控制台（常驻右侧栏）',
        onClick: () => setUI({ open: !st.open }),
      }, '⛨ RedTeam')
    }

    /** 侧栏「全面浏览」：在新浏览器窗口打开完整控制台（当前窗口不受影响）。 */
    /** @param {RtWideProps} props */
    function FullButton(props) {
      const open = () => {
        try { window.open(window.location.href.split('#')[0] + '#redteam-full', '_blank', 'noopener') } catch { /* 被浏览器拦截 */ }
      }
      return h('button', {
        className: 'rt-icon-btn',
        onClick: open,
      }, h('span', { style: { fontSize: 14 } }, '⛶'), props.wide ? h('span', null, '全面浏览') : null)
    }

    /* ---------------------------------------------------------- 插件入口 */
    /** 唯一硬依赖：槽位注册表。 */
    const inject = ['slots']

    /**
     * 注入样式 + 三处槽位。样式标签与宽度变量随 fiber 卸载一起移除。
     * @param ctx - 客户端根上下文。
     */
    /** @param {RtHostContext} ctx */
    function apply(ctx) {
      const styleTag = document.createElement('style')
      styleTag.setAttribute('data-redteam-ui', '1')
      styleTag.textContent = CSS
      document.head.append(styleTag)

      ctx.effect(() => () => {
        styleTag.remove()
        dockWidthTag = null
      })

      ctx.slots.inject('shell.overlay', () => ctx.slots.register(
        { name: 'shell.overlay', id: 'redteam-console', order: 50 },
        () => h(Panel),
      ))
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
        { name: 'sidebar.footer.action', id: 'redteam-toggle', order: 50, label: 'RedTeam' },
        (props) => h(SidebarButton, props),
      ))
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
        { name: 'sidebar.footer.action', id: 'redteam-full', order: 51, label: '全面浏览' },
        (props) => h(FullButton, props),
      ))
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
        { name: 'conversation.session.header.utilities', id: 'redteam-header-toggle', order: 50, label: 'RedTeam' },
        () => h(HeaderButton),
      ))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
