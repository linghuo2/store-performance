'use strict';
/*
 * db.js —— 纯前端数据层 + MQTT 实时同步
 * 把原 server.js 的存储 / 权限 / 提成计算 / 汇总 / 鉴权 / 导出 全部移植到浏览器端。
 * 多端通过公共 MQTT broker（broker.emqx.io，WebSocket）按「门店空间(room)」同步全量状态。
 * 注意：此为演示级架构，数据经公共 broker 中转，非敏感内部数据可接受；请勿用于机密业务。
 */
window.DB = (function () {
  /* 多 broker 冗余（2026-10-19 事故后加）：
     公共 broker 的「留存消息」只存在内存里，broker 一重启就全没了 —— 一旦丢失，
     新设备打开就是空的，老设备之间也互相看不到对方的新登记（表现为「数据停在 X 号」）。
     所以同时连 3 家独立 broker，订阅全部、发布全部：任意一家留存还在，数据就能接力回来。
     老版本设备仍只连第 1 家（emqx），而新版会向 3 家全发，因此完全向后兼容。 */
  /* 第三家实测：broker.hivemq.com 从国内网络连不上（超时），
     换成它同厂的 www.mqtt-dashboard.com（同为 HiveMQ 公共集群，实测可达）。 */
  const BROKERS = [
    { name: '主·EMQX',     url: 'wss://broker.emqx.io:8084/mqtt' },
    { name: '备·EMQX中国', url: 'wss://broker-cn.emqx.io:8084/mqtt' },
    { name: '备·HiveMQ',   url: 'wss://www.mqtt-dashboard.com:8884/mqtt' }
  ];
  const DEFAULT_ROOM = 'shop_mendian';   // 正式门店码（没带 ?room= 时一律用它，绝不随机）
  const rand = () => Math.random().toString(36).slice(2, 10);

  let room = null;
  let state = null;            // { version, ts, db }
  let clients = [];            // [{ name, url, cli, connected }]
  let updateCb = null;

  /* ---- 未同步标记：本地有改动但一家 broker 都没发出去（店里信号差最常见） ---- */
  let unsynced = false;        // 有改动没发出去
  let unsyncedSince = 0;
  let lastPublishAt = 0;       // 最近一次成功发出去的时间
  let retryTimer = null;

  /* ---- 分片接收缓冲（2026-10-20 加，解决压缩后仍会超限的问题） ---- */
  let partBuf = {};            // 已收到的分片 { 序号: 内容 }
  let partExpect = 0;          // 目录声明的总片数（0 = 当前不是分片模式）
  let partTotal = 0;           // 目录声明的总长度，用于校验拼接是否完整
  let partWarnTimer = null;
  let partManifest = '';       // 当前目录原文（用于三家 broker 重复投递时去重）
  let partMismatchAt = 0;      // 首次出现「新旧分片混拼导致长度不符」的时间，用于节流与自愈
  let lastOkManifest = '';     // 最近一次成功组装并合并的目录
  let lastPartCount = 0;       // 上次发布用了几片（用于清除残留的过期分片）
  let publishSeq = 0;          // 发布序号：分片是限速异步发的，新发布要让旧的半截作废

  /* ---- 反向覆盖防护（旧设备持旧数据上线会把线上整包盖掉，2026-09-08 事故后加） ---- */
  let remoteShadow = null;       // 最近一次收到的「线上完整数据」快照（原始，未与本机合并）
  let remoteShadowVer = 0;       // 该快照对应的版本号
  let lastGuard = null;          // { missing, ts, healed } 最近一次上传前自检结果
  let pendingConnectPublish = null; // 连上 broker 后待执行的首次上传（等线上留存到达后再发）
  let connectPublishTimer = null;

  const lsKey = () => 'wb_shop_' + room;
  const lsUserKey = () => 'wb_user_' + room;

  /* ----------------------------- 密码（演示级 SHA-256） ----------------------------- */
  async function hashPassword(pw) {
    const enc = new TextEncoder().encode(pw);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return 'sha256:' + [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  async function verifyPassword(pw, stored) {
    if (!stored || !stored.startsWith('sha256:')) return false;
    return (await hashPassword(pw)) === stored;
  }

  /* ----------------------------- 种子数据（贴合用户当前门店类目） ----------------------------- */
  function defaultCategories() {
    return [
      { name: '头疗', subs: [{ name: '生姜', rate: 0, fixed: 35, price: 109, memberPrice: 99 }, { name: '草本', rate: 0, fixed: 35, price: 109, memberPrice: 99 }, { name: '速洗', rate: 0, fixed: 20, price: 68.8, memberPrice: 58.8 }] },
      { name: '脸', subs: [{ name: '脸', rate: 0, fixed: 40, price: 109, memberPrice: 99 }, { name: '脸（加班）', rate: 0.5, fixed: 0, price: 109, memberPrice: 99 }] },
      { name: '采耳', subs: [{ name: '30分钟', rate: 0, fixed: 30, price: 86, memberPrice: 76 }, { name: '30分钟（加班）', rate: 0.5, fixed: 0, price: 86, memberPrice: 76 }] },
      { name: '组合', subs: [{ name: '头+脸', rate: 0, fixed: 65, price: 194, memberPrice: 174 }, { name: '头+肩', rate: 0, fixed: 65, price: 194, memberPrice: 174 }, { name: '头+采耳', rate: 0, fixed: 65, price: 194, memberPrice: 174 }] },
      { name: '其他', subs: [] }
    ];
  }
  async function seedDB() {
    const d = { regions: [{ id: 'r1', name: '华东大区' }], stores: [], users: [], records: [], members: [], categories: defaultCategories() };
    /* 注意：这里**只建老板账号**，不再塞任何演示店员/店长/区域经理。
       历史教训（2026-09-10）：旧版会在这里生成「王总/张店长/李店长/小王/小赵/小钱/小孙」
       等 7 个假账号，一旦有设备落到新房间（或本地缓存被清）重新播种，这些假人就会被
       合并进真实数据，表现为「突然出现很多无效店员」。新房间必须是干净的。 */
    d.stores.push({ id: 's1', name: '门店1', commissionRate: 0.10, commissionFixed: 0, regionId: 'r1' });
    d.stores.push({ id: 's2', name: '门店2', commissionRate: 0.12, commissionFixed: 0, regionId: 'r1' });
    const add = async (username, password, name, role, opts) => {
      opts = opts || {};
      d.users.push({
        id: 'u_' + rand(), username, password: await hashPassword(password), name, role,
        storeId: opts.storeId || null, regionId: opts.regionId || null, active: true,
        createdAt: new Date().toISOString()
      });
    };
    await add('boss', 'boss123', '老板', 'boss', {});
    return d;
  }

  /* ----------------------------- 本地持久化 ----------------------------- */
  function saveLocal() { try { localStorage.setItem(lsKey(), JSON.stringify(state)); } catch (e) {} }
  function loadLocal() {
    try { const s = localStorage.getItem(lsKey()); if (s) return JSON.parse(s); } catch (e) {}
    return null;
  }

  /* ----------------------------- 业务函数 ----------------------------- */
  function getDB() { return state.db; }
  function getStore(id) { return state.db.stores.find(s => s.id === id) || null; }
  function findUser(id) { return state.db.users.find(u => u.id === id) || null; }
  function findSubCategory(category, subName) {
    if (!category || !subName) return null;
    const cat = state.db.categories.find(c => c.name === category);
    if (!cat) return null;
    const sub = (cat.subs || []).find(s => (typeof s === 'object' ? s.name : s) === subName);
    if (!sub) return null;
    return typeof sub === 'object' ? sub : { name: sub, rate: 0, fixed: 0, price: 0 };
  }
  function calcCommission(amount, store, sub) {
    let rate = Number(store && store.commissionRate) || 0;
    let fixed = Number(store && store.commissionFixed) || 0;
    if (sub && (Number(sub.rate) > 0 || Number(sub.fixed) > 0)) { rate = Number(sub.rate) || 0; fixed = Number(sub.fixed) || 0; }
    return Math.round((amount * rate + fixed) * 100) / 100;
  }
  function publicUser(u) {
    const st = u.storeId ? getStore(u.storeId) : null;
    return { id: u.id, username: u.username, name: u.name, role: u.role, storeId: u.storeId, storeName: st ? st.name : null, regionId: u.regionId, active: u.active };
  }
  function accessibleStores(user) {
    if (user.role === 'boss') return state.db.stores;
    if (user.role === 'regional') return state.db.stores.filter(s => s.regionId === user.regionId);
    if (user.role === 'manager') { const s = getStore(user.storeId); return s ? [s] : []; }
    return [];
  }
  function filterRecords(records, user) {
    if (user.role === 'boss') return records;
    if (user.role === 'regional') { const ids = new Set(accessibleStores(user).map(s => s.id)); return records.filter(r => ids.has(r.storeId)); }
    if (user.role === 'manager') return records.filter(r => r.storeId === user.storeId);
    return records.filter(r => r.clerkId === user.id);
  }
  function filterUsers(users, user) {
    if (user.role === 'boss') return users;
    if (user.role === 'regional') { const ids = new Set(accessibleStores(user).map(s => s.id)); return users.filter(u => u.id === user.id || (u.storeId && ids.has(u.storeId))); }
    if (user.role === 'manager') return users.filter(u => u.storeId === user.storeId);
    return users.filter(u => u.id === user.id);
  }
  function accessibleRegions(user) {
    if (user.role === 'boss') return state.db.regions;
    if (user.role === 'regional') return state.db.regions.filter(r => r.id === user.regionId);
    return [];
  }
  function applyTimeFilter(records, range) {
    if (!range) return records;
    let out = records;
    if (range.month) out = out.filter(r => (r.date || '').slice(0, 7) === range.month);
    if (range.from) out = out.filter(r => (r.date || '') >= range.from);
    if (range.to) out = out.filter(r => (r.date || '') <= range.to);
    return out;
  }
  function computeSummary(user, range) {
    const stores = accessibleStores(user);
    const users = filterUsers(state.db.users, user);
    let records = filterRecords(state.db.records, user);
    records = applyTimeFilter(records, range);
    const totalSales = records.reduce((s, r) => s + r.amount, 0);
    const totalCommission = records.reduce((s, r) => s + r.commission, 0);
    const byStore = stores.map(st => {
      const rs = records.filter(r => r.storeId === st.id);
      return { id: st.id, name: st.name, sales: rs.reduce((s, r) => s + r.amount, 0), commission: rs.reduce((s, r) => s + r.commission, 0), count: rs.length, clerks: state.db.users.filter(u => u.storeId === st.id && u.role === 'clerk' && u.active).length };
    });
    const byClerk = users.filter(u => u.role === 'clerk').map(cl => {
      const rs = records.filter(r => r.clerkId === cl.id);
      return { id: cl.id, name: cl.name, storeId: cl.storeId, sales: rs.reduce((s, r) => s + r.amount, 0), commission: rs.reduce((s, r) => s + r.commission, 0), count: rs.length };
    });
    const catMap = {};
    for (const r of records) {
      const k = (r.category && r.category.trim()) || '未分类';
      if (!catMap[k]) catMap[k] = { name: k, sales: 0, commission: 0, count: 0, subs: {} };
      catMap[k].sales += r.amount; catMap[k].commission += r.commission; catMap[k].count += 1;
      const sk = (r.subCategory && r.subCategory.trim()) || '—';
      if (!catMap[k].subs[sk]) catMap[k].subs[sk] = { name: sk, sales: 0, count: 0 };
      catMap[k].subs[sk].sales += r.amount; catMap[k].subs[sk].count += 1;
    }
    const byCategory = Object.values(catMap).sort((a, b) => b.sales - a.sales).map(c => ({ name: c.name, sales: c.sales, commission: c.commission, count: c.count, subs: Object.values(c.subs).sort((a, b) => b.sales - a.sales) }));
    return { totalSales, totalCommission, recordCount: records.length, clerkCount: users.filter(u => u.role === 'clerk' && u.active).length, byStore, byClerk, byCategory };
  }

  /* ----------------------------- 登录 / 当前用户 ----------------------------- */
  function getCurrentUser() {
    const id = localStorage.getItem(lsUserKey());
    if (!id) return null;
    const u = findUser(id);
    return u && u.active ? publicUser(u) : null;
  }
  /* 新设备扫码首次打开时，线上数据要等 MQTT 保留消息送达（通常几百毫秒～几秒）。
     若此时就验证密码，本机还是空/旧数据，必然报「密码错误」。登录前先等一下同步。 */
  function waitForSync(maxMs) {
    return new Promise(resolve => {
      if (remoteShadow) return resolve(true);
      if (!anyConnected()) return resolve(false);   // 根本没连上，别干等
      const t0 = Date.now(), limit = maxMs || 3000;
      const iv = setInterval(() => {
        if (remoteShadow || Date.now() - t0 >= limit) { clearInterval(iv); resolve(!!remoteShadow); }
      }, 100);
    });
  }
  async function login(username, password) {
    const synced = await waitForSync(3000);
    const u = state.db.users.find(x => x.username === username && x.active);
    if (!u) {
      const known = (state.db.users || []).some(x => x.username === username);
      if (known) return { ok: false, error: '该账号已停用，请联系店长' };
      /* 本机压根没这个账号：多半是数据还没同步下来，而不是真的密码错 */
      return { ok: false, error: synced ? '用户名或密码错误' : '数据同步中，请稍候 5 秒后重试' };
    }
    if (!(await verifyPassword(password, u.password))) {
      return { ok: false, error: synced ? '密码错误' : '数据同步中，请稍候 5 秒后重试' };
    }
    localStorage.setItem(lsUserKey(), u.id);
    return { ok: true, user: publicUser(u) };
  }
  function logout() { localStorage.removeItem(lsUserKey()); }
  async function changePassword(current, next) {
    const u = findUser(localStorage.getItem(lsUserKey()));
    if (!u) return { ok: false, error: '未登录' };
    if (!(await verifyPassword(current, u.password))) return { ok: false, error: '当前密码不正确' };
    if (next.length < 6) return { ok: false, error: '新密码至少 6 位' };
    u.password = await hashPassword(next);
    u.pwdAt = Date.now();                            // 密码专用时间戳，多端合并时永远取最新
    /* 必须更新 updatedAt：多端合并时同 id 冲突取 updatedAt 较新者，
       若不更新，其它设备上该用户只要有一条更新时间更晚的旧记录，就会把新密码顶掉。 */
    u.updatedAt = new Date().toISOString();
    publishState();
    return { ok: true };
  }
  async function resetPassword(targetId, pw) {
    const u = findUser(targetId);
    if (!u) return { ok: false, error: '人员不存在' };
    if (pw.length < 6) return { ok: false, error: '新密码至少 6 位' };
    u.password = await hashPassword(pw);
    u.pwdAt = Date.now();                     // 密码专用时间戳，多端合并时永远取最新
    u.updatedAt = new Date().toISOString();   // 同上：保证新密码在多端合并中胜出
    publishState();
    return { ok: true };
  }

  /* ----------------------------- 变更操作（改后 publishState） ----------------------------- */
  function publishState() {
    buildOutgoing();                       // 自检 + 并回线上缺失数据 + 版本递增 + 落盘
    const sent = publishAll();             // 向 3 家 broker 全发
    if (sent > 0) unsynced = false;
    else { if (!unsynced) unsyncedSince = Date.now(); unsynced = true; }   // 一家都没通 → 标记为未同步
    if (updateCb) updateCb();
  }
  async function addRegion(name) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    state.db.regions.push({ id: 'r_' + rand(), name }); publishState(); return { ok: true };
  }
  async function deleteRegion(id) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    if (state.db.stores.some(s => s.regionId === id)) return { ok: false, error: '该区域仍有门店，无法删除' };
    state.db.regions = state.db.regions.filter(r => r.id !== id);
    state.db.deleted = state.db.deleted || {}; state.db.deleted.regions = state.db.deleted.regions || {};
    state.db.deleted.regions[id] = Date.now();
    publishState(); return { ok: true };
  }
  async function addStore(body) {
    const me = getCurrentUser();
    if (me.role !== 'boss' && me.role !== 'regional') return { ok: false, error: '无权限' };
    let regionId = null;
    if (me.role === 'regional') regionId = me.regionId;
    else if (body.regionId) { const reg = state.db.regions.find(r => r.id === body.regionId); if (reg) regionId = reg.id; }
    state.db.stores.push({ id: 's_' + rand(), name: body.name, commissionRate: Number(body.commissionRate) || 0.1, commissionFixed: Number(body.commissionFixed) || 0, regionId, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    publishState(); return { ok: true };
  }
  async function updateStore(id, body) {
    const me = getCurrentUser(); const st = getStore(id); if (!st) return { ok: false };
    if (me.role === 'regional' && st.regionId !== me.regionId) return { ok: false, error: '无权限' };
    if (me.role !== 'boss' && me.role !== 'regional') return { ok: false, error: '无权限' };
    if (body.name !== undefined) st.name = String(body.name).trim() || st.name;
    if (body.commissionRate !== undefined) { const r = Number(body.commissionRate); if (!isNaN(r)) st.commissionRate = r; }
    if (body.commissionFixed !== undefined) { const f = Number(body.commissionFixed); if (!isNaN(f)) st.commissionFixed = f; }
    if (body.regionId !== undefined && me.role === 'boss') { const reg = state.db.regions.find(r => r.id === body.regionId); if (reg) st.regionId = reg.id; }
    st.updatedAt = new Date().toISOString();
    publishState(); return { ok: true };
  }
  async function deleteStore(id) {
    const me = getCurrentUser(); const st = getStore(id); if (!st) return { ok: false };
    if (me.role === 'regional' && st.regionId !== me.regionId) return { ok: false, error: '无权限' };
    if (me.role !== 'boss' && me.role !== 'regional') return { ok: false, error: '无权限' };
    if (state.db.records.some(r => r.storeId === id)) return { ok: false, error: '该门店已有业绩记录，无法删除' };
    if (state.db.users.some(x => x.storeId === id && x.active)) return { ok: false, error: '该门店仍有在岗人员，无法删除' };
    state.db.stores = state.db.stores.filter(s => s.id !== id);
    state.db.users = state.db.users.filter(x => x.storeId !== id);
    state.db.deleted = state.db.deleted || {}; state.db.deleted.stores = state.db.deleted.stores || {};
    state.db.deleted.stores[id] = Date.now();
    publishState(); return { ok: true };
  }
  async function addUser(body) {
    const me = getCurrentUser();
    if (me.role !== 'boss' && me.role !== 'regional' && me.role !== 'manager') return { ok: false, error: '无权限' };
    if (!body.name || !body.username) return { ok: false, error: '姓名和账号必填' };
    if (state.db.users.some(x => x.username === body.username)) return { ok: false, error: '账号已存在' };
    let storeId = null, regionId = null;
    if (me.role === 'boss') {
      if (body.role === 'boss') { }
      else if (body.role === 'regional') { regionId = body.regionId || null; if (!regionId || !state.db.regions.find(r => r.id === regionId)) return { ok: false, error: '请选择有效区域' }; }
      else if (body.role === 'manager' || body.role === 'clerk') { storeId = body.storeId || null; if (!storeId || !getStore(storeId)) return { ok: false, error: '请选择有效门店' }; }
    } else if (me.role === 'regional') {
      if (body.role !== 'manager' && body.role !== 'clerk') return { ok: false, error: '仅可创建本大区店长/店员' };
      storeId = body.storeId || null; const s = storeId && getStore(storeId);
      if (!s || s.regionId !== me.regionId) return { ok: false, error: '门店须属于本大区' };
    } else { if (body.role !== 'clerk') return { ok: false, error: '无权限' }; storeId = me.storeId; }
    const uNow = new Date().toISOString();
    const nu = { id: 'u_' + rand(), username: body.username, password: await hashPassword(body.password || '123456'), name: body.name, role: body.role, storeId, regionId, active: true, createdAt: uNow, updatedAt: uNow };
    state.db.users.push(nu); publishState(); return { ok: true };
  }
  async function updateUser(id, body) {
    const me = getCurrentUser(); const t = findUser(id); if (!t) return { ok: false, error: '用户不存在' };
    if (me.role === 'boss') { }
    else if (me.role === 'regional') {
      const ids = new Set(accessibleStores(me).map(s => s.id));
      if (t.role === 'boss' || t.role === 'regional') return { ok: false, error: '无权限' };
      if (!t.storeId || !ids.has(t.storeId)) return { ok: false, error: '无权限' };
    } else if (me.role === 'manager' && t.storeId === me.storeId && t.role === 'clerk') { }
    else return { ok: false, error: '无权限' };
    if (body.name !== undefined) {
      const name = (body.name || '').trim();
      if (!name) return { ok: false, error: '姓名不能为空' };
      t.name = name;
    }
    t.updatedAt = new Date().toISOString();
    publishState(); return { ok: true };
  }
  async function deleteUser(id) {
    const me = getCurrentUser(); const t = findUser(id); if (!t) return { ok: false, error: '用户不存在' };
    if (me.role === 'boss') { }
    else if (me.role === 'regional') {
      const ids = new Set(accessibleStores(me).map(s => s.id));
      if (t.id === me.id) return { ok: false, error: '不能删除自己' };
      if (t.role === 'boss' || t.role === 'regional') return { ok: false, error: '无权限' };
      if (!t.storeId || !ids.has(t.storeId)) return { ok: false, error: '无权限' };
    } else if (me.role === 'manager' && t.storeId === me.storeId && t.role === 'clerk') { }
    else return { ok: false, error: '无权限' };
    if (t.id === me.id) return { ok: false, error: '不能删除自己' };
    state.db.users = state.db.users.filter(u => u.id !== id);
    state.db.deleted = state.db.deleted || {}; state.db.deleted.users = state.db.deleted.users || {};
    state.db.deleted.users[id] = Date.now();
    publishState(); return { ok: true };
  }
  async function addRecord(body) {
    const me = getCurrentUser();
    let storeId = (me.role === 'boss' || me.role === 'regional') ? body.storeId : me.storeId;
    if (!storeId) return { ok: false, error: '缺少门店' };
    const store = getStore(storeId); if (!store) return { ok: false, error: '门店无效' };
    if (me.role === 'regional' && store.regionId !== me.regionId) return { ok: false, error: '无权限' };
    if ((me.role === 'manager' || me.role === 'clerk') && storeId !== me.storeId) return { ok: false, error: '无权限操作其他门店' };
    let clerkId, clerkName;
    if (me.role === 'clerk') { clerkId = me.id; clerkName = me.name; }
    else { const clerk = state.db.users.find(x => x.id === body.clerkId && x.role === 'clerk' && x.storeId === storeId && x.active); if (!clerk) return { ok: false, error: '店员无效' }; clerkId = clerk.id; clerkName = clerk.name; }
    const amount = Number(body.amount); if (!(amount >= 0)) return { ok: false, error: '金额无效' };
    const date = (body.date || '').trim() || new Date().toISOString().slice(0, 10);
    const category = (body.category || '').toString().trim().slice(0, 30);
    const subCategory = (body.subCategory || '').toString().trim().slice(0, 50);
    const payMethod = (body.payMethod || '').toString().trim().slice(0, 10);
    let memberId = null, memberName = null;
    if (payMethod === '会员') {
      const mId = (body.memberId || '').toString().trim();
      const member = mId ? (state.db.members || []).find(x => x.id === mId) : null;
      if (!member) return { ok: false, error: '请选择有效会员' };
      if (member.storeId !== storeId) return { ok: false, error: '该会员不属于本门店' };
      if (member.balance < amount) return { ok: false, error: '会员余额不足（当前余额 ' + member.balance.toFixed(2) + ' 元）' };
      member.balance = Math.round((member.balance - amount) * 100) / 100;
      memberId = member.id; memberName = member.name;
    }
    const nowIso = new Date().toISOString();
    const rec = { id: 'r_' + rand(), storeId, storeName: store.name, clerkId, clerkName, date, amount, category, subCategory, payMethod, memberId, memberName, commission: calcCommission(amount, store, findSubCategory(category, subCategory)), note: body.note || '', createdBy: me.id, createdAt: nowIso, updatedAt: nowIso };
    state.db.records.push(rec); publishState(); return { ok: true, record: rec };
  }
  async function updateRecord(id, body) {
    const me = getCurrentUser(); const rec = state.db.records.find(r => r.id === id); if (!rec) return { ok: false, error: '记录不存在' };
    const store = getStore(rec.storeId);
    const canEdit = me.role === 'boss' || (me.role === 'regional' && store && store.regionId === me.regionId) || (me.role === 'manager' && me.storeId === rec.storeId) || (me.role === 'clerk' && me.id === rec.clerkId);
    if (!canEdit) return { ok: false, error: '无权限' };
    // 先回退旧的会员扣款（避免与后续重扣重复）
    if (rec.memberId && rec.payMethod === '会员') {
      const oldM = (state.db.members || []).find(m => m.id === rec.memberId);
      if (oldM) oldM.balance = Math.round((oldM.balance + rec.amount) * 100) / 100;
    }
    if (body.date !== undefined) rec.date = String(body.date);
    if (body.storeId !== undefined && body.storeId !== rec.storeId) {
      if (me.role !== 'boss' && me.role !== 'regional') return { ok: false, error: '无权限修改归属门店' };
      const ns = getStore(body.storeId); if (!ns) return { ok: false, error: '门店无效' };
      if (me.role === 'regional' && ns.regionId !== me.regionId) return { ok: false, error: '无权限操作其他大区门店' };
      rec.storeId = ns.id; rec.storeName = ns.name;
    }
    if (body.clerkId !== undefined && body.clerkId !== rec.clerkId) {
      if (me.role !== 'boss' && me.role !== 'regional') return { ok: false, error: '无权限修改归属店员' };
      const clerk = state.db.users.find(x => x.id === body.clerkId && x.role === 'clerk' && x.active && x.storeId === rec.storeId);
      if (!clerk) return { ok: false, error: '该店员不属于本记录所属门店' };
      rec.clerkId = clerk.id; rec.clerkName = clerk.name;
    }
    if (body.amount !== undefined) { const a = Number(body.amount); if (a >= 0) rec.amount = a; }
    if (body.note !== undefined) rec.note = String(body.note);
    if (body.payMethod !== undefined) rec.payMethod = String(body.payMethod || '').trim().slice(0, 10);
    if (body.category !== undefined) rec.category = String(body.category || '').trim().slice(0, 30);
    if (body.subCategory !== undefined) rec.subCategory = String(body.subCategory || '').trim().slice(0, 50);
    if (body.memberId !== undefined) rec.memberId = (body.memberId || '').toString().trim() || null;
    // 若最终为会员支付且关联了会员，重新扣减余额
    if (rec.payMethod === '会员' && rec.memberId) {
      const m = (state.db.members || []).find(x => x.id === rec.memberId);
      if (!m) return { ok: false, error: '会员不存在' };
      if (m.balance < rec.amount) return { ok: false, error: '会员余额不足（当前余额 ' + m.balance.toFixed(2) + ' 元），无法保存' };
      m.balance = Math.round((m.balance - rec.amount) * 100) / 100;
      rec.memberName = m.name;
    } else { rec.memberId = null; rec.memberName = null; }
    rec.commission = calcCommission(rec.amount, getStore(rec.storeId), findSubCategory(rec.category, rec.subCategory));
    rec.updatedAt = new Date().toISOString();
    publishState(); return { ok: true };
  }
  async function deleteRecord(id) {
    const me = getCurrentUser(); const rec = state.db.records.find(r => r.id === id); if (!rec) return { ok: false };
    const store = getStore(rec.storeId);
    const can = me.role === 'boss' || (me.role === 'regional' && store && store.regionId === me.regionId) || (me.role === 'manager' && me.storeId === rec.storeId) || (me.role === 'clerk' && me.id === rec.clerkId);
    if (!can) return { ok: false, error: '无权限' };
    // 删除会员消费记录时，回退会员余额
    if (rec.memberId && rec.payMethod === '会员') {
      const m = (state.db.members || []).find(x => x.id === rec.memberId);
      if (m) m.balance = Math.round((m.balance + rec.amount) * 100) / 100;
    }
    state.db.records = state.db.records.filter(r => r.id !== id);
    state.db.deleted = state.db.deleted || {}; state.db.deleted.records = state.db.deleted.records || {};
    state.db.deleted.records[id] = Date.now(); // 墓碑：防止其他设备把已删记录"复活"
    publishState(); return { ok: true };
  }
  async function addCategory(name) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    if (!name) return { ok: false, error: '大类名称必填' };
    if (state.db.categories.some(c => c.name === name)) return { ok: false, error: '该大类已存在' };
    /* 重新新增以前删过的名字：必须清掉本地旧墓碑，否则自己回显一合并就被抹掉 */
    state.db.deleted = state.db.deleted || {}; state.db.deleted.categories = state.db.deleted.categories || {};
    delete state.db.deleted.categories[name];
    /* 必须写 createdAt/updatedAt：合并按时间戳分新旧，缺了会被判成旧数据顶掉 */
    const now = new Date().toISOString();
    state.db.categories.push({ name, subs: [], createdAt: now, updatedAt: now });
    publishState(); return { ok: true };
  }
  async function renameCategory(oldName, newName) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    if (!newName || !newName.trim()) return { ok: false };
    newName = newName.trim();
    if (newName !== oldName && state.db.categories.some(c => c.name === newName)) return { ok: false, error: '该大类名已存在' };
    const cat = state.db.categories.find(c => c.name === oldName); if (!cat) return { ok: false, error: '大类不存在' };
    if (newName !== oldName) state.db.records.forEach(r => { if (r.category === oldName) r.category = newName; });
    cat.name = newName;
    cat.updatedAt = new Date().toISOString();
    if (newName !== oldName) {
      state.db.deleted = state.db.deleted || {}; state.db.deleted.categories = state.db.deleted.categories || {};
      state.db.deleted.categories[oldName] = Date.now();
      /* 新名字若以前被删过，旧墓碑会让改名后的大类在合并时消失，一并清掉 */
      delete state.db.deleted.categories[newName];
    }
    publishState(); return { ok: true };
  }
  async function deleteCategory(name) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    state.db.categories = state.db.categories.filter(c => c.name !== name);
    state.db.deleted = state.db.deleted || {}; state.db.deleted.categories = state.db.deleted.categories || {};
    state.db.deleted.categories[name] = Date.now();
    publishState(); return { ok: true };
  }
  async function setSubs(catName, subs, renameSub) {
    if (getCurrentUser().role !== 'boss') return { ok: false, error: '无权限' };
    const cat = state.db.categories.find(c => c.name === catName); if (!cat) return { ok: false, error: '大类不存在' };
    const sNow = new Date().toISOString();
    cat.subs = (Array.isArray(subs) ? subs : []).map(s => (s && typeof s === 'object') ? Object.assign({}, s, { updatedAt: sNow }) : s);
    cat.updatedAt = sNow;
    if (renameSub && renameSub.from != null && renameSub.to != null && String(renameSub.from) !== String(renameSub.to)) {
      const from = String(renameSub.from), to = String(renameSub.to).trim();
      state.db.records.forEach(r => { if (r.category === catName && r.subCategory === from) r.subCategory = to; });
    }
    publishState(); return { ok: true };
  }

  /* ----------------------------- 会员管理（门店储值卡） ----------------------------- */
  function canManageMember(me, m) {
    if (me.role === 'boss') return true;
    if (me.role === 'regional') { const s = getStore(m.storeId); return !!(s && s.regionId === me.regionId); }
    if (me.role === 'manager') return m.storeId === me.storeId;
    return false;
  }
  function getMembers(user) {
    const list = state.db.members || [];
    if (user.role === 'boss') return list;
    if (user.role === 'regional') { const ids = new Set(accessibleStores(user).map(s => s.id)); return list.filter(m => m.storeId && ids.has(m.storeId)); }
    if (user.role === 'manager') return list.filter(m => m.storeId === user.storeId);
    if (user.role === 'clerk') return list.filter(m => m.storeId === user.storeId); // 店员可看本店会员用于登记
    return [];
  }
  async function addMember(body) {
    const me = getCurrentUser();
    if (me.role !== 'boss' && me.role !== 'regional' && me.role !== 'manager') return { ok: false, error: '无权限' };
    if (!body || !body.name || !body.name.trim()) return { ok: false, error: '会员姓名必填' };
    let storeId = null;
    if (me.role === 'manager') storeId = me.storeId;
    else if (body.storeId) {
      const s = getStore(body.storeId);
      if (!s) return { ok: false, error: '门店无效' };
      if (me.role === 'regional' && s.regionId !== me.regionId) return { ok: false, error: '无权限' };
      storeId = s.id;
    }
    if (!storeId) return { ok: false, error: '请选择所属门店' };
    const balance = Number(body.balance);
    if (!(balance >= 0)) return { ok: false, error: '初始余额需为非负数字' };
    state.db.members = state.db.members || [];
    const mNow = new Date().toISOString();
    state.db.members.push({ id: 'm_' + rand(), name: String(body.name).trim(), phone: String(body.phone || '').trim(), balance: Math.round(balance * 100) / 100, storeId, createdAt: mNow, updatedAt: mNow });
    publishState(); return { ok: true };
  }
  async function updateMember(id, body) {
    const me = getCurrentUser(); const m = (state.db.members || []).find(x => x.id === id); if (!m) return { ok: false, error: '会员不存在' };
    if (!canManageMember(me, m)) return { ok: false, error: '无权限' };
    if (body.name !== undefined) { const n = String(body.name || '').trim(); if (!n) return { ok: false, error: '姓名不能为空' }; m.name = n; }
    if (body.phone !== undefined) m.phone = String(body.phone || '').trim();
    m.updatedAt = new Date().toISOString();
    publishState(); return { ok: true };
  }
  async function rechargeMember(id, amount) {
    const me = getCurrentUser(); const m = (state.db.members || []).find(x => x.id === id); if (!m) return { ok: false, error: '会员不存在' };
    if (!canManageMember(me, m)) return { ok: false, error: '无权限' };
    const amt = Number(amount); if (!(amt > 0)) return { ok: false, error: '充值金额需大于 0' };
    m.balance = Math.round((m.balance + amt) * 100) / 100;
    m.updatedAt = new Date().toISOString();
    publishState(); return { ok: true };
  }
  async function deleteMember(id) {
    const me = getCurrentUser(); const m = (state.db.members || []).find(x => x.id === id); if (!m) return { ok: false, error: '会员不存在' };
    if (!canManageMember(me, m)) return { ok: false, error: '无权限' };
    const rNow = new Date().toISOString();
    state.db.members = state.db.members.filter(x => x.id !== id);
    state.db.records.forEach(r => { if (r.memberId === id) { r.memberId = null; r.updatedAt = rNow; } }); // 保留消费记录，仅解除关联
    state.db.deleted = state.db.deleted || {}; state.db.deleted.members = state.db.deleted.members || {};
    state.db.deleted.members[id] = Date.now();
    publishState(); return { ok: true };
  }

  /* ----------------------------- MQTT 同步 ----------------------------- */
  /* 状态迁移：老数据可能缺新加的字段（成员、价格等），同步/加载时自动补齐，防止 undefined.push 崩溃 */
  function migrateState() {
    if (!state) state = { version: 1, ts: Date.now(), db: {} };
    if (!state.db) state.db = {};
    if (!Array.isArray(state.db.members)) state.db.members = [];
    if (!Array.isArray(state.db.records)) state.db.records = [];
    if (!Array.isArray(state.db.users)) state.db.users = [];
    if (!Array.isArray(state.db.stores)) state.db.stores = [];
    if (!Array.isArray(state.db.regions)) state.db.regions = [];
    if (!Array.isArray(state.db.categories)) state.db.categories = defaultCategories();
    /* 大类条目形状兜底：老版本设备可能写入 {name}（没有 subs），渲染和「+ 小类」都会炸 */
    state.db.categories.forEach(c => { if (c && typeof c === 'object' && !Array.isArray(c.subs)) c.subs = []; });
    if (!state.db.deleted || typeof state.db.deleted !== 'object') state.db.deleted = {};
    ['records', 'users', 'members', 'stores', 'regions', 'categories'].forEach(k => {
      if (!state.db.deleted[k] || typeof state.db.deleted[k] !== 'object') state.db.deleted[k] = {};
    });
  }

  /* ----------------------------- 多端合并（按 id 并集） ----------------------------- */
  /* 重要：旧版用「整包覆盖 + 版本号大者胜」，只要有一台设备持有旧数据上线，
     就会把其他设备新增的记录整个抹掉（表现为「数据停在过去的某一天」）。
     现改为：按 id 取并集 + 更新时间戳新者胜 + 删除墓碑，新增数据永不丢失。 */
  function tsOf(x) {
    if (!x) return 0;
    const t = Date.parse(x.updatedAt || x.createdAt || 0);
    return isNaN(t) ? 0 : t;
  }
  function mergeById(base, inc, key) {
    const out = new Map();
    (Array.isArray(base) ? base : []).forEach(x => { if (x && x[key] != null) out.set(String(x[key]), x); });
    (Array.isArray(inc) ? inc : []).forEach(x => {
      if (!x || x[key] == null) return;
      const k = String(x[key]);
      const cur = out.get(k);
      if (!cur) { out.set(k, x); return; }        // 新增项：直接并入（旧版会在这里丢数据）
      if (tsOf(x) > tsOf(cur)) out.set(k, x);      // 同 id 冲突：取更新时间较新的一方
    });
    return Array.from(out.values());
  }
  /* 密码单独保护：用户记录整体按 updatedAt 取新，但密码改用独立的 pwdAt（毫秒时间戳）取新。
     原因：密码是最敏感也最容易出事的字段。若某台设备时钟偏快、或其用户记录后来被改过名字/门店，
     它的整条记录 updatedAt 会更晚，就会把老板刚重置的新密码顶回旧密码，表现为「改了密码却登不上」。
     有了 pwdAt，无论记录主体谁胜出，密码永远取「最后一次改密码」的那一个。 */
  function mergeUsers(base, inc) {
    const out = mergeById(base, inc, 'id');
    const map = new Map();
    out.forEach(u => { if (u && u.id != null) map.set(String(u.id), u); });
    const consider = arr => (arr || []).forEach(x => {
      if (!x || x.id == null) return;
      const at = Number(x.pwdAt) || 0;
      if (!at || !x.password) return;
      const cur = map.get(String(x.id));
      if (!cur) return;
      if (at > (Number(cur.pwdAt) || 0)) { cur.password = x.password; cur.pwdAt = at; }
    });
    consider(base); consider(inc);
    return out;
  }
  function mergeCats(base, inc) {
    const map = new Map();
    (Array.isArray(base) ? base : []).forEach(c => { if (c && c.name != null) map.set(String(c.name), Object.assign({}, c, { subs: (c.subs || []).slice() })); });
    (Array.isArray(inc) ? inc : []).forEach(c => {
      if (!c || c.name == null) return;
      const k = String(c.name);
      let cur = map.get(k);
      if (!cur) { map.set(k, Object.assign({}, c, { subs: (c.subs || []).slice() })); return; }
      const subMap = new Map();
      cur.subs.forEach(s => { const nm = (typeof s === 'object' ? s.name : s); if (nm != null) subMap.set(String(nm), s); });
      (c.subs || []).forEach(s => {
        const nm = (typeof s === 'object' ? s.name : s); if (nm == null) return;
        const kk = String(nm), cs = subMap.get(kk);
        if (cs == null) { subMap.set(kk, s); return; }
        if (typeof s === 'object' && typeof cs === 'object') { if (tsOf(s) > tsOf(cs)) subMap.set(kk, s); }
        else if (typeof s === 'object' && typeof cs !== 'object') subMap.set(kk, s);
      });
      cur.subs = Array.from(subMap.values());
      if (tsOf(c) > tsOf(cur)) { cur.updatedAt = c.updatedAt; }
    });
    return Array.from(map.values());
  }
  function applyTombstones(d) {
    const del = (d && d.deleted) || {};
    /* 墓碑只删「比删除动作旧」的实体。历史事故：删过「美容」后重新新增同名大类，
       设备收到自己/他人的回显一合并，旧墓碑按名字把它抹掉 → toast 提示「大类已新增」
       但列表里瞬间消失、往上找不到。实体 updatedAt 比墓碑新 = 删除后重新加的，必须保留。 */
    const tombMs = t => (t && typeof t === 'object') ? (Number(t.deletedAt) || tsOf(t)) : (Number(t) || 0);
    const alive = (t, entity) => t == null || tsOf(entity) > tombMs(t);
    const drop = (arrName, key) => {
      const m = del[arrName];
      if (!m || !Array.isArray(d[arrName])) return;
      d[arrName] = d[arrName].filter(x => !(x && x[key] != null && !alive(m[String(x[key])], x)));
    };
    drop('records', 'id'); drop('users', 'id'); drop('members', 'id'); drop('stores', 'id'); drop('regions', 'id');
    const mc = del.categories;
    if (mc && Array.isArray(d.categories)) d.categories = d.categories.filter(c => !(c && c.name != null && !alive(mc[String(c.name)], c)));
    return d;
  }
  function mergeDB(baseDb, incDb) {
    const b = baseDb || {}, i = incDb || {};
    const pick = k => Object.assign({}, (b.deleted && b.deleted[k]) || {}, (i.deleted && i.deleted[k]) || {});
    const merged = {
      regions: mergeById(b.regions, i.regions, 'id'),
      stores: mergeById(b.stores, i.stores, 'id'),
      users: mergeUsers(b.users, i.users),      // 密码按 pwdAt 单独取新，防止被旧记录顶回
      records: mergeById(b.records, i.records, 'id'),
      members: mergeById(b.members, i.members, 'id'),
      categories: mergeCats(b.categories, i.categories),
      deleted: { records: pick('records'), users: pick('users'), members: pick('members'), stores: pick('stores'), regions: pick('regions'), categories: pick('categories') }
    };
    return applyTombstones(merged);
  }
  /* 上传前自检：本机若缺少线上已有的记录，先并回再上传 —— 绝不用旧数据覆盖他人的新数据。
     返回「补回条数」；0 表示本机不缺。 */
  function guardBeforePublish() {
    if (!state || !state.db || !remoteShadow) return 0;
    const tomb = (state.db.deleted && state.db.deleted.records) || {};
    const localIds = new Set((state.db.records || []).map(r => String(r.id)));
    const missing = (remoteShadow.records || []).filter(r =>
      r && r.id != null && !localIds.has(String(r.id)) && !tomb[String(r.id)]
    ).length;
    if (missing > 0) {
      state.db = mergeDB(remoteShadow, state.db);   // 以线上为底，把本机缺失的并回来
      state.ts = Date.now();
      saveLocal();
    }
    if ((remoteShadowVer || 0) > (state.version || 0)) state.version = remoteShadowVer;
    lastGuard = { missing, ts: Date.now(), healed: missing > 0 };
    return missing;
  }
  function notifySync(msg, isErr) {
    try { if (typeof window !== 'undefined' && typeof window.__wbSyncToast === 'function') window.__wbSyncToast(msg, !!isErr); } catch (e) {}
  }
  /* 生成即将上传的快照（已通过自检，不含被本机误删的线上数据） */
  function buildOutgoing() {
    migrateState();
    const healed = guardBeforePublish();
    state.version = (state.version || 0) + 1;
    state.ts = Date.now();
    saveLocal();
    if (healed > 0) {
      notifySync('已自动从线上补回 ' + healed + ' 条记录，未覆盖他人登记的数据', false);
    }
    return state;
  }
  function mergeIncoming(payload) {
    try {
      const inc = unpackPayload(payload);
      if (!inc || !inc.db) return;
      /* 线上已回到「单包」模式（GZ1 或明文）：清掉残留的分片接收状态，
         否则孤立旧分片可能触发一次不该有的分片重组。 */
      resetSplitState();
      migrateState();
      remoteShadow = inc.db;                        // 记住线上长什么样，用于上传前自检
      remoteShadowVer = inc.version || 0;
      state.db = mergeDB(state.db, inc.db);      // 按 id 并集，不再整包覆盖
      state.version = Math.max(state.version || 0, inc.version || 0);
      state.ts = Date.now();
      saveLocal();
      if (updateCb) updateCb();
      // 线上留存已到，立刻放行连接后的首次上传（此时已是合并后的数据）
      if (pendingConnectPublish) { const f = pendingConnectPublish; pendingConnectPublish = null; clearTimeout(connectPublishTimer); f(); }
    } catch (e) {}
  }
  const baseTopic = () => 'shop/' + room + '/state';
  const partTopic = i => 'shop/' + room + '/state/p' + i;

  function splitPayload(s) {
    const n = Math.ceil(s.length / CHUNK);
    const out = [];
    for (let i = 0; i < n; i++) out.push(s.substr(i * CHUNK, CHUNK));
    return out;
  }
  /* 把打包后的载荷发到所有 broker：不超限就一整条，超限自动分片。返回发出去的家数。 */
  function publishPayload(payload) {
    const parts = payload.length > SAFE_MAX ? splitPayload(payload) : null;
    const want = parts ? parts.length : 0;
    const seq = ++publishSeq;            // 分片是异步发的，期间若又有新改动，旧的那批要作废
    let sent = 0;
    const live = () => clients.filter(c => c.cli && c.connected);
    if (!parts) {
      live().forEach(c => { try { c.cli.publish(baseTopic(), payload, { qos: 0, retain: true }); sent++; } catch (e) {} });
    } else {
      /* 顺序至关重要（2026-12-22 事故修复）：先逐片发送所有分片，最后一片发完才发目录。
         若先发目录，接收端（含发布者自己）会立刻拿 broker 上上一轮残留的旧分片去拼新目录，
         长度必然不符并报「线上数据分片长度不符」，随后新到的分片又因 partExpect 已清零
         被全部忽略 —— 表现为设备一直弹红错、数据怎么都同步不过来。 */
      /* 限速逐片发：一口气推十几片大消息会被 broker 丢掉（实测丢 3 片），必须间隔 */
      const targets = live();
      let doneParts = 0;
      parts.forEach((p, i) => {
        setTimeout(() => {
          if (seq !== publishSeq) return;               // 已有更新的发布，放弃这次半截的
          targets.forEach(c => { try { c.cli.publish(partTopic(i), p, { qos: 0, retain: true }); } catch (e) {} });
          if (++doneParts === parts.length) {
            targets.forEach(c => {
              try { c.cli.publish(baseTopic(), SPLIT_PREFIX + parts.length + ':' + payload.length, { qos: 0, retain: true }); sent++; }
              catch (e) {}
            });
            if (sent > 0) lastPublishAt = Date.now();
          }
        }, i * PART_DELAY);
      });
    }
    /* 数据变小、片数变少时，把上一版残留的多余分片清掉（发空 retain 是 MQTT 标准的清除方式），
       否则下次片数重新变多时，可能拼进一个过期分片 —— 但即使拼错，长度校验也会拦下。 */
    for (let i = want; i < lastPartCount; i++) {   // 空消息很小，不会被丢，无需限速
      live().forEach(c => { try { c.cli.publish(partTopic(i), '', { qos: 0, retain: true }); } catch (e) {} });
    }
    lastPartCount = want;
    return sent;
  }

  /* 向所有已连接的 broker 广播当前状态；返回实际发出去的家数（0 = 一家都没通） */
  function publishAll() {
    if (!state) return 0;
    const payload = packPayload(state);      // 压缩后再发，否则超过 broker 上限会被静默丢弃
    checkPayloadSize(payload);
    const sent = publishPayload(payload);
    if (sent > 0) lastPublishAt = Date.now();
    return sent;
  }
  function anyConnected() { return clients.some(c => c.connected); }

  /* ---------------- 分片接收：目录 + 数据块 → 拼回完整载荷 ---------------- */
  function onManifest(body) {
    const m = body.slice(SPLIT_PREFIX.length).split(':');
    const n = parseInt(m[0], 10);
    if (!(n > 0)) return;
    partExpect = n;
    partTotal = parseInt(m[1], 10) || 0;
    partManifest = body;
    partMismatchAt = 0;
    /* 绝不在这里清空 partBuf！真实 broker 的 retained 消息到达顺序不保证，
       分片常常比目录先到 —— 一清空就永远凑不齐（表现为「数据死活同步不过来」）。
       旧分片的安全性由两道保险兜住：新分片会覆盖同序号旧片；拼错则长度校验拦下。 */
    tryAssemble();
    if (partExpect) {                // 还没齐：4 秒后仍缺片就明确报警，绝不静默失败
      if (partWarnTimer) clearTimeout(partWarnTimer);
      partWarnTimer = setTimeout(() => {
        if (!partExpect) return;
        let missing = 0;
        for (let i = 0; i < partExpect; i++) if (typeof partBuf[i] !== 'string') missing++;
        notifySync('线上数据分片不完整（缺 ' + missing + '/' + partExpect + ' 片），本次未更新，稍后会自动重试', true);
      }, 4000);
    }
  }
  function onPart(idx, s) {
    if (s === '') { delete partBuf[idx]; return; }   // 空 payload = 已被清除的分片，不能当数据拼进去
    partBuf[idx] = s;
    tryAssemble();
  }
  function resetSplitState() {
    partExpect = 0; partTotal = 0; partManifest = ''; partMismatchAt = 0;
    if (partWarnTimer) { clearTimeout(partWarnTimer); partWarnTimer = null; }
  }
  function tryAssemble() {
    if (!partExpect) return;
    for (let i = 0; i < partExpect; i++) if (typeof partBuf[i] !== 'string') return;
    let s = '';
    for (let i = 0; i < partExpect; i++) s += partBuf[i];
    const total = partTotal, mani = partManifest;
    if (total && s.length !== total) {
      /* 新旧分片短暂混拼（旧版设备仍先发目录、后发分片，或目录先于最后一片到达）：
         不要立刻作废本轮，否则后面逐片到达的新分片会被 partExpect=0 全部忽略，
         页面就一直卡在「长度不符」而永远同步不过来。
         保留期望让新片覆盖旧片后自动重新拼装；只有持续 5 秒仍不符才报警并放弃本轮。 */
      if (!partMismatchAt) partMismatchAt = Date.now();
      else if (Date.now() - partMismatchAt > 5000) {
        notifySync('线上数据分片长度不符（' + s.length + '≠' + total + '），已跳过以免写坏数据', true);
        resetSplitState();
      }
      return;
    }
    resetSplitState();
    /* 三家 broker 各会送来一份相同的目录与分片，去重只处理一次，避免重复合并开销 */
    if (mani && mani === lastOkManifest) return;
    lastOkManifest = mani;
    mergeIncoming(s);
  }

  /* ============================ 载荷压缩（2026-10-19 事故根因修复） ============================
     实测：公共 broker EMQX 的单条消息上限在 64KB～128KB 之间（64KB 通过、128KB 被拒），
     超过后**静默丢弃、不报任何错**。本系统每次登记都上传一份「全量状态」，
     数据量一涨过上限，所有上传就都石沉大海 —— 表现正是「数据停在 X 号」（本次停在 10/15）。
     实测 686 条 = 243KB，gzip 后仅 23KB（base64 后 30KB），压缩率约 9%。
     格式：压缩后加前缀 GZ1:；未压缩的老数据没有前缀，照样能读 —— 与老版本设备双向兼容。 */
  const PACK_PREFIX = 'GZ1:';
  const SAFE_MAX = 60000;        // 安全线（EMQX 实测 64KB 可过，留点余量）
  /* 分片（2026-10-20 加）：压缩只能把 1500 条压到 65KB —— 仍超安全线，11 月底必然复发。
     所以再叠一层：压缩后仍超安全线就拆成多片，每片 48KB，发到 state/p0、state/p1…
     主 topic 只发一行「目录」GZ2:<片数>:<总长度>。这样容量不再有实际上限。
     每片都远低于 60KB，永远不会触发 broker 的静默丢弃。 */
  const SPLIT_PREFIX = 'GZ2:';
  const CHUNK = 48000;
  /* 逐片间隔：实测（.workbuddy/probe_split.js）连续快速推送多片 47KB 消息时，
     EMQX 会丢片（18 片只收到 15 片）—— 不是分片方案不行，是发太快。
     加 150ms 间隔后三家全部收全 18 片、4000 条还原无损。别把这个值改小。 */
  const PART_DELAY = 150;
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function bytesToB64(u8) {      // 手写 base64：不依赖 btoa，分块处理避免大数组爆栈
    let out = '';
    /* 分块大小必须是 3 的倍数：base64 以 3 字节为一组，
       若块长不是 3 的倍数，块尾会插入 padding '='，把下一块的对齐整体打乱 —— 
       表现为小数据正常、超过一个块（几万字节）后解压失败。踩过这个坑。 */
    const CH = 3 * 8192;
    for (let i = 0; i < u8.length; i += CH) {
      const chunk = u8.subarray(i, Math.min(i + CH, u8.length));
      let s = '';
      for (let j = 0; j < chunk.length; j++) s += String.fromCharCode(chunk[j]);
      out += b64EncodeChars(s);
    }
    return out;
  }
  function b64EncodeChars(s) {
    let out = '';
    for (let i = 0; i < s.length; i += 3) {
      const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1), c2 = s.charCodeAt(i + 2);
      out += B64[c0 >> 2];
      out += B64[((c0 & 3) << 4) | ((c1 || 0) >> 4)];
      out += isNaN(c1) ? '=' : B64[((c1 & 15) << 2) | ((c2 || 0) >> 6)];
      out += isNaN(c2) ? '=' : B64[c2 & 63];
    }
    return out;
  }
  function b64ToBytes(b64) {
    const bin = b64.replace(/[^A-Za-z0-9+/]/g, '');
    const out = new Uint8Array(Math.floor(bin.length * 3 / 4));
    let p = 0;
    for (let i = 0; i < bin.length; i += 4) {
      const a = B64.indexOf(bin[i]), b = B64.indexOf(bin[i + 1]);
      const c = B64.indexOf(bin[i + 2]), d = B64.indexOf(bin[i + 3]);
      const n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
      if (p < out.length) out[p++] = (n >> 16) & 255;
      if (c >= 0 && p < out.length) out[p++] = (n >> 8) & 255;
      if (d >= 0 && p < out.length) out[p++] = n & 255;
    }
    return out.subarray(0, p);
  }
  /* 打包：能压就压（压缩后体积极小，才扛得住 broker 的大小限制） */
  function packPayload(obj) {
    const s = JSON.stringify(obj);
    try {
      if (typeof pako !== 'undefined' && typeof pako.gzip === 'function') {
        const gz = pako.gzip(s, { level: 6 });
        return PACK_PREFIX + bytesToB64(gz);
      }
    } catch (e) {}
    return s;                       // pako 没加载成功就原样发（老行为）
  }
  /* 解包：自动识别压缩与否，老设备发来的未压缩数据照样能读 */
  function unpackPayload(str) {
    if (typeof str === 'string' && str.slice(0, PACK_PREFIX.length) === PACK_PREFIX) {
      try {
        if (typeof pako === 'undefined' || typeof pako.ungzip !== 'function') return null;
        return JSON.parse(pako.ungzip(b64ToBytes(str.slice(PACK_PREFIX.length)), { to: 'string' }));
      } catch (e) { return null; }
    }
    try { return JSON.parse(str); } catch (e) { return null; }
  }
  /* 上传前的体积体检：分片后每片都在安全线内，所以不会再「超限失败」。
     但片数过多会增加「任一片丢失就整包作废」的概率，超过 20 片时给出提醒。 */
  function checkPayloadSize(payload) {
    if (payload.length <= SAFE_MAX) return true;
    const n = Math.ceil(payload.length / CHUNK);
    if (n > 20) {
      console.warn('[同步] 压缩后 ' + Math.round(payload.length / 1024) + ' KB，需分 ' + n + ' 片');
      notifySync('数据量很大（分 ' + n + ' 片传输），建议归档历史数据以加快同步', false);
    }
    return true;
  }

  /* ============================ 设备间接力（2026-10-19 加） ============================
     背景：公共 broker 的「留存消息」只存内存，broker 一重启就全没了。
     三家全丢时，单靠 broker 已拿不回数据 —— 但店里通常至少有一台设备（老板电脑/店长手机）
     是开着页面的，它本地那份数据就是活的备份。
     机制：新设备上线后往 hello 频道喊一声「我这儿是空的，谁有数据？」，在线的伙伴听到后
     把自己那份（已与线上合并过的完整版）推回 state 频道，新设备就能重建。
     —— 纯 MQTT，无任何外部服务依赖；旧版本设备不订阅 hello，因此不会被打扰，完全向后兼容。 */
  const myPeerId = 'p' + rand() + Date.now();
  let helloCount = 0, helloWindowStart = 0;
  let helloOnConnectDone = false;   // 每次连上线只安排一次求助（多 broker 不重复）
  const answeredAt = new Map();       // 伙伴 id -> 上次应答时间（避免同一个人反复打扰）
  function helloQuotaLeft() {
    const now = Date.now();
    if (now - helloWindowStart > 60000) { helloWindowStart = now; helloCount = 0; }
    return helloCount < 3;            // 每 60 秒最多求助 3 次，防止刷屏
  }
  function sendHello() {
    if (!clients.length || !anyConnected()) return;
    if (!helloQuotaLeft()) return;
    helloCount++;
    const payload = JSON.stringify({ who: myPeerId, ts: Date.now() });
    clients.forEach(c => {
      if (c.cli && c.connected) { try { c.cli.publish('shop/' + room + '/hello', payload, { qos: 0 }); } catch (e) {} }
    });
  }
  /* 应答：把「已与线上留存取过并集」的完整数据推回去。
     先走 guardBeforePublish()，确保自己手上缺的那部分也补上了再发，绝不拿残缺数据糊弄人。
     不 ++version、不写 localStorage —— 这只是原样托出，不产生新的改动。 */
  function answerHello() {
    if (!state || !state.db) return;
    migrateState();
    guardBeforePublish();
    const now = Date.now();
    const payload = packPayload({ version: state.version || 0, ts: now, db: state.db });
    const sent = publishPayload(payload);      // 同样走分片，大数据也能完整托出
    if (sent > 0) lastPublishAt = now;
  }
  function onHello(payloadStr) {
    let h = null; try { h = JSON.parse(payloadStr); } catch (e) { return; }
    if (!h || !h.who || h.who === myPeerId) return;      // 忽略自己的回声
    const now = Date.now();
    if (now - (answeredAt.get(h.who) || 0) < 30000) return;  // 同一台设备 30 秒内只答一次
    answeredAt.set(h.who, now);
    // 随机错峰：多台设备同时在线时不至于一起涌上去
    setTimeout(answerHello, 120 + Math.floor(Math.random() * 500));
  }

  function connectMQTT() {
    if (typeof mqtt === 'undefined') { console.warn('mqtt lib 未加载'); return; }
    clients = BROKERS.map(b => {
      let cli = null;
      try {
        cli = mqtt.connect(b.url, { clientId: 'wb_' + rand() + Date.now(), clean: true, connectTimeout: 8000, reconnectPeriod: 3000 });
      } catch (e) { cli = null; }
      const rec = { name: b.name, url: b.url, cli, connected: false };
      if (!cli) return rec;
      cli.on('connect', () => {
        rec.connected = true;
        try { cli.subscribe('shop/' + room + '/state', { qos: 0 }); } catch (e) {}
        try { cli.subscribe('shop/' + room + '/state/+', { qos: 0 }); } catch (e) {}  // 分片频道（大数据拆成多片）
        try { cli.subscribe('shop/' + room + '/hello', { qos: 0 }); } catch (e) {}   // 求助频道
        /* 关键：不立刻上传。MQTT 的保留消息会在订阅后稍晚送达，
           若此刻抢先上传本机（可能已落后）的数据，就会把线上整包覆盖 —— 这是 9/8 事故的根因。
           改为：等线上留存到达（或最多等 3 秒）再上传，且上传前会先并回本机缺失的数据。
           多 broker 下只排一次队（哪家先到都一样），避免重复上传。 */
        if (!pendingConnectPublish) {
          pendingConnectPublish = () => {
            if (!state) return;
            buildOutgoing();
            const n = publishAll();
            if (n > 0) { unsynced = false; }
            if (updateCb) updateCb();
          };
          connectPublishTimer = setTimeout(() => {
            if (pendingConnectPublish) { const f = pendingConnectPublish; pendingConnectPublish = null; f(); }
          }, 3000);
        }
        /* 上线求助：若 broker 的留存已被清空，靠在线的伙伴把数据送回来。
           只在「首次连上」时喊（三家 broker 都会触发 connect，别重复消耗配额）；
           5 秒后若线上数据仍未到，再补喊一次。 */
        if (!helloOnConnectDone) {
          helloOnConnectDone = true;
          setTimeout(sendHello, 800);
          setTimeout(() => { if (!remoteShadow) sendHello(); }, 5000);
        }
        if (updateCb) updateCb();
      });
      cli.on('message', (topic, message) => {
        const s = message.toString();
        if (topic === 'shop/' + room + '/hello') { onHello(s); return; }
        if (topic === baseTopic()) {
          if (s.slice(0, SPLIT_PREFIX.length) === SPLIT_PREFIX) onManifest(s);
          else mergeIncoming(s);
          return;
        }
        const pfx = baseTopic() + '/p';
        if (topic.indexOf(pfx) === 0) {                 // state/pN 分片
          const idx = parseInt(topic.slice(pfx.length), 10);
          if (!isNaN(idx)) onPart(idx, s);
        }
      });
      cli.on('error', () => {});
      cli.on('close', () => { rec.connected = false; });
      cli.on('offline', () => { rec.connected = false; });
      return rec;
    });
    /* 未同步自动重试：店里信号差时，登记完没发出去，恢复网络后 20 秒内自动补传 */
    try {
      if (retryTimer) clearInterval(retryTimer);
      if (typeof setInterval === 'function') {
        retryTimer = setInterval(() => {
          if (unsynced && state && anyConnected()) { publishState(); }
        }, 20000);
        /* Node 环境下（单元测试）要 unref，否则定时器会吊住事件循环导致进程不退出；
           浏览器里 timer 没有 unref 方法，需先判断存在性。 */
        if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
      }
    } catch (e) {}
  }

  /* ----------------------------- 初始化 ----------------------------- */
  async function init(cb) {
    let roomParam = null;
    try {
      const u = new URL(location.href);
      roomParam = u.searchParams.get('room');
      /* 绝不随机生成房间：随机房间 = 空数据库 = 一打开就是「数据全没了」+ 满屏演示店员。
         没带门店码时一律回落到默认正式房间 shop_mendian，并把参数补回地址栏。 */
      room = roomParam || DEFAULT_ROOM;
      if (room !== roomParam) { u.searchParams.set('room', room); history.replaceState(null, '', u.toString()); }
    } catch (e) { room = room || DEFAULT_ROOM; }
    updateCb = cb || null;
    const local = loadLocal();
    if (local && local.db) state = local;
    else { state = { version: 1, ts: Date.now(), db: await seedDB() }; saveLocal(); }
    migrateState();
    state.version = (state.version || 0) + 1; state.ts = Date.now(); saveLocal();
    connectMQTT();
    return state;
  }
  function getRoom() { return room; }
  function isConnected() { return anyConnected(); }

  /* ----------------------------- Excel 导出（SheetJS） ----------------------------- */
  function buildExportRows(recs, user) {
    const isBossLike = (user.role === 'boss' || user.role === 'regional');
    const header = isBossLike
      ? ['日期', '门店', '店员', '大类', '小类', '支付方式', '业绩金额', '提成比例', '固定提成', '提成', '备注']
      : (user.role === 'manager'
        ? ['日期', '店员', '大类', '小类', '支付方式', '业绩金额', '提成比例', '固定提成', '提成', '备注']
        : ['日期', '大类', '小类', '支付方式', '业绩金额', '提成比例', '固定提成', '提成', '备注']);
    const rows = [header];
    const sorted = [...recs].sort((a, b) => (a.date + a.id).localeCompare(b.date + b.id));
    for (const r of sorted) {
      const st = getStore(r.storeId) || {};
      const rate = Number(st.commissionRate) || 0;
      const fixed = Number(st.commissionFixed) || 0;
      const cells = [r.date];
      if (isBossLike) cells.push(st.name || r.storeName || '');   // 档案优先，快照只作兜底
      if (user.role !== 'clerk') cells.push(r.clerkName);
      cells.push(r.category || '', r.subCategory || '', r.payMethod || '', r.amount, rate, fixed, r.commission, r.note || '');
      rows.push(cells);
    }
    return rows;
  }
  let xlsxLoading = null;
  function ensureXLSX() {
    if (typeof XLSX !== 'undefined') return Promise.resolve(true);
    if (xlsxLoading) return xlsxLoading;
    xlsxLoading = new Promise(resolve => {
      const s = document.createElement('script');
      s.src = 'vendor/xlsx.full.min.js';
      s.onload = () => resolve(typeof XLSX !== 'undefined');
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
    return xlsxLoading;
  }
  async function exportXLSX(recs, user, month) {
    const ok = await ensureXLSX();
    if (!ok) { alert('Excel 导出组件加载失败，请检查网络后重试'); return; }
    const rows = buildExportRows(recs, user);
    const ws = XLSX.utils.aoa_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '业绩月报');
    XLSX.writeFile(wb, '业绩月报_' + (month || '全部') + '.xlsx');
  }
  async function exportMembers(members, stores, user) {
    const ok = await ensureXLSX();
    if (!ok) { alert('Excel 导出组件加载失败，请检查网络后重试'); return; }
    const storeName = id => { const s = (stores || []).find(x => x.id === id); return s ? s.name : ''; };
    const consumeMap = {};
    (state.db.records || []).forEach(r => {
      if (r.memberId && r.payMethod === '会员') consumeMap[r.memberId] = (consumeMap[r.memberId] || 0) + Number(r.amount || 0);
    });
    const rows = [['姓名', '手机号', '所属门店', '剩余金额(元)', '累计消费(元)', '创建日期']];
    const sorted = [...(members || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh'));
    for (const m of sorted) {
      rows.push([m.name, m.phone || '', storeName(m.storeId), m.balance, consumeMap[m.id] || 0, (m.createdAt || '').slice(0, 10)]);
    }
    const ws = XLSX.utils.aoa_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '会员信息');
    const tag = (user && user.role === 'manager') ? (user.storeName || '本店') : '全部';
    XLSX.writeFile(wb, '会员信息_' + tag + '.xlsx');
  }

  /* ----------------------------- 月度 Excel 月报 ----------------------------- */
  /* 界面上看到的和导出的 Excel 用的是同一份 buildMonthlySheets 结果，避免「屏幕上一个数、表格里另一个数」。
     月报只认自己的时间区间（opts.from / opts.to），不接顶部的经营总览筛选。 */
  const ROLE_CN = { boss: '老板', regional: '区域经理', manager: '店长', clerk: '店员' };
  const WEEK_CN_ = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function pct(n, total) { return total > 0 ? Math.round((n / total) * 1000) / 10 : 0; }
  function safeName(s) { return String(s == null ? '' : s).replace(/[\\/:*?"<>|\r\n]/g, '_').trim(); }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function ymd_(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

  /* 月报文件名：正好一整天 → 月报_2026-10-20；正好一整月 → 月报_2026-10；否则 → 月报_起_至 */
  function reportFileName(opts) {
    const o = opts || {};
    const scope = safeName(o.scope || '');
    const head = '月报' + (scope ? '_' + scope : '');
    const f = o.from || '', t = o.to || '';
    if (f && f === t) return head + '_' + f + '.xlsx';
    if (f && t && f.slice(0, 7) === t.slice(0, 7) && f.slice(8) === '01' && isMonthEnd(t)) {
      return head + '_' + f.slice(0, 7) + '.xlsx';
    }
    if (f && t) return head + '_' + f + '_至_' + t + '.xlsx';
    return head + '_全部.xlsx';
  }
  function isMonthEnd(iso) {
    const p = String(iso).split('-').map(Number);
    if (p.length < 3) return false;
    return new Date(p[0], p[1], 0).getDate() === p[2];
  }

  function buildMonthlySheets(recs, user, opts) {
    const o = opts || {}, u = user || {};
    const list = (recs || []).filter(r => r && (r.date || '').slice(0, 10));
    const isBossLike = (u.role === 'boss' || u.role === 'regional');
    /* 门店名以 storeId 查档案为准，记录里的 storeName 只是兜底快照
       （老数据/演示数据里残留过旧店名，直接信快照会把门店名显示错） */
    const storeNameOf = r => {
      const st = getStore(r.storeId) || {};
      return (st.name || r.storeName || '');
    };

    const count = list.length;
    const sales = list.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    const commission = list.reduce((a, r) => a + (Number(r.commission) || 0), 0);
    const avg = count ? sales / count : 0;

    /* 按日 */
    const dayMap = {};
    list.forEach(r => {
      const d = (r.date || '').slice(0, 10);
      if (!dayMap[d]) dayMap[d] = { count: 0, sales: 0, commission: 0 };
      dayMap[d].count++;
      dayMap[d].sales += Number(r.amount) || 0;
      dayMap[d].commission += Number(r.commission) || 0;
    });
    const dayKeys = Object.keys(dayMap).sort();
    const byDay = {
      header: ['日期', '星期', '笔数', '业绩', '提成', '客单价'],
      rows: dayKeys.map(d => {
        const p = String(d).split('-').map(Number);
        const w = (p.length >= 3) ? WEEK_CN_[new Date(p[0], p[1] - 1, p[2]).getDay()] : '';
        const v = dayMap[d];
        return [d, w, v.count, v.sales, v.commission, v.count ? v.sales / v.count : 0];
      })
    };
    let best = null;
    dayKeys.forEach(d => { if (!best || dayMap[d].sales > best.sales) best = { date: d, sales: dayMap[d].sales }; });

    /* 按员工 */
    const staffMap = {};
    list.forEach(r => {
      const k = r.clerkId || '__' + (r.clerkName || '未署名');
      if (!staffMap[k]) staffMap[k] = { name: r.clerkName || '未署名', store: storeNameOf(r), count: 0, sales: 0, commission: 0 };
      staffMap[k].count++;
      staffMap[k].sales += Number(r.amount) || 0;
      staffMap[k].commission += Number(r.commission) || 0;
    });
    const byStaff = {
      header: isBossLike ? ['员工', '门店', '笔数', '业绩', '提成', '业绩占比(%)'] : ['员工', '笔数', '业绩', '提成', '业绩占比(%)'],
      rows: Object.keys(staffMap).map(k => staffMap[k]).sort((a, b) => b.sales - a.sales).map(v => {
        const base = isBossLike ? [v.name, v.store, v.count, v.sales, v.commission, pct(v.sales, sales)]
          : [v.name, v.count, v.sales, v.commission, pct(v.sales, sales)];
        return base;
      })
    };

    /* 按大类 / 按支付方式 */
    const groupBy = key => {
      const m = {};
      list.forEach(r => { const k = String(r[key] || '未填写'); m[k] = m[k] || { count: 0, sales: 0 }; m[k].count++; m[k].sales += Number(r.amount) || 0; });
      return {
        header: ['项目', '笔数', '业绩', '业绩占比(%)'],
        rows: Object.keys(m).map(k => [k, m[k].count, m[k].sales, pct(m[k].sales, sales)]).sort((a, b) => b[2] - a[2])
      };
    };
    const byCat = groupBy('category');
    const byPay = groupBy('payMethod');

    const storeSet = new Set(list.map(storeNameOf).filter(Boolean));
    const nowD = new Date();
    const label = o.label || ((o.from || o.to) ? [o.from, o.to].filter(Boolean).join(' 至 ') : '全部日期');
    const overview = [
      ['统计区间', label],
      ['导出时间', ymd_(nowD) + ' ' + pad2(nowD.getHours()) + ':' + pad2(nowD.getMinutes())],
      ['导出人', (u.name || '') + (ROLE_CN[u.role] ? '（' + ROLE_CN[u.role] + '）' : '')],
      ['登记笔数', count],
      ['业绩合计', sales],
      ['提成合计', commission],
      ['客单价', avg],
      ['有登记天数', dayKeys.length],
      ['日均业绩', dayKeys.length ? sales / dayKeys.length : 0],
      ['最高单日', best ? (best.date + '（' + best.sales + '）') : '—'],
      ['涉及员工数', Object.keys(staffMap).length],
      ['涉及门店数', storeSet.size]
    ];

    return {
      meta: {
        from: o.from || '', to: o.to || '', label,
        count, sales, commission, avg,
        days: dayKeys.length,
        avgByDay: dayKeys.length ? sales / dayKeys.length : 0,
        best, staffCount: Object.keys(staffMap).length, storeCount: storeSet.size
      },
      overview,
      detail: buildExportRows(list, u),
      byDay, byStaff, byCat, byPay
    };
  }

  async function exportMonthlyReport(recs, user, opts) {
    const ok = await ensureXLSX();
    if (!ok) { alert('Excel 导出组件加载失败，请检查网络后重试'); return false; }
    const o = opts || {};
    const data = buildMonthlySheets(recs, user, o);
    const wb = XLSX.utils.book_new();

    const push = (name, rows, widths) => {
      const ws = XLSX.utils.aoa_to_sheet(rows);
      if (widths) ws['!cols'] = widths.map(w => ({ wch: w }));
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    /* 概览：标题 + 指标两列，金额列给足宽度避免显示成 #### */
    push('月报概览', [['门店业绩月报'], []].concat(data.overview), [{ wch: 14 }, { wch: 26 }]);
    push('业绩明细', data.detail, [{ wch: 12 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 24 }]);
    push('按日汇总', [data.byDay.header].concat(data.byDay.rows), [{ wch: 12 }, { wch: 8 }, { wch: 8 }, { wch: 14 }, { wch: 14 }, { wch: 12 }]);
    push('员工汇总', [data.byStaff.header].concat(data.byStaff.rows), [{ wch: 12 }, { wch: 14 }, { wch: 8 }, { wch: 14 }, { wch: 14 }, { wch: 12 }]);
    push('大类汇总', [data.byCat.header].concat(data.byCat.rows), [{ wch: 16 }, { wch: 8 }, { wch: 14 }, { wch: 12 }]);
    push('支付方式汇总', [data.byPay.header].concat(data.byPay.rows), [{ wch: 16 }, { wch: 8 }, { wch: 14 }, { wch: 12 }]);

    XLSX.writeFile(wb, reportFileName(o));
    return true;
  }

  /* ----------------------------- 同步体检 / 数据抢救 ----------------------------- */
  function getSyncInfo() {
    const recs = (state && state.db && state.db.records) || [];
    const mems = (state && state.db && state.db.members) || [];
    const dates = recs.map(r => r.date || '').filter(Boolean).sort();
    const byDate = {};
    dates.forEach(d => { byDate[d] = (byDate[d] || 0) + 1; });
    return {
      room,
      version: (state && state.version) || 0,
      ts: (state && state.ts) || 0,
      connected: anyConnected(),
      brokers: clients.map(c => ({ name: c.name, connected: !!c.connected })),
      brokerOk: clients.filter(c => c.connected).length,
      brokerTotal: clients.length,
      unsynced,                          // 有改动没发出去（信号差时会是 true）
      unsyncedSince: unsyncedSince || 0,
      lastPublishAt: lastPublishAt || 0,
      peerId: myPeerId,
      peersAnswered: answeredAt.size,    // 本机应答过几个伙伴（说明本机数据在往外接力）
      recordCount: recs.length,
      memberCount: mems.length,
      firstDate: dates[0] || '',
      lastDate: dates[dates.length - 1] || '',
      recentDates: Object.keys(byDate).sort().slice(-7).map(d => d + '(' + byDate[d] + ')'),
      guard: getGuardInfo()
    };
  }
  /* 供界面顶部横幅使用：本机是否有改动没能发到线上 */
  function getUnsyncedInfo() {
    return {
      unsynced,
      since: unsyncedSince || 0,
      lastPublishAt: lastPublishAt || 0,
      connected: anyConnected(),
      brokerOk: clients.filter(c => c.connected).length,
      brokerTotal: clients.length
    };
  }
  /* --------------------- 无效/演示数据扫描与清理 --------------------- */
  /* 历史遗留：旧版 seedDB 会自动生成 7 个演示账号 + 2 个演示门店名。
     任何一台设备落到空房间（或缓存被清）重新播种后，这些假人就会被合并进真实数据，
     表现为「突然出现很多无效店员」。这里提供扫描 + 一键清理（走墓碑，全设备同步生效）。 */
  const DEMO_USERNAMES = ['reg1', 'mgrA', 'mgrB', 'clerkA1', 'clerkA2', 'clerkB1', 'clerkB2'];
  const DEMO_NAMES = ['小王', '小赵', '小钱', '小孙', '张店长', '李店长', '王总（华东区域经理）'];
  const DEMO_STORE_NAMES = ['门店A（旗舰店）', '门店B（社区店）', '门店1', '门店2'];
  /* 判定依据要写清楚：让用户能自己判断这是不是当初留下的初始账号，而不是盲删。 */
  function demoReason(u) {
    const r = [];
    if (DEMO_USERNAMES.indexOf(u.username) >= 0) r.push('账号名 ' + u.username + ' 是系统初始账号');
    if (DEMO_NAMES.indexOf(u.name) >= 0) r.push('姓名「' + u.name + '」是系统初始演示人');
    const lack = ['updatedAt', 'createdAt'].filter(k => !u[k]);
    if (lack.length) r.push('缺时间戳（老格式数据）');
    return r.join('；') || '疑似初始账号';
  }
  function isDemoUser(u) {
    if (!u) return false;
    if (DEMO_USERNAMES.indexOf(u.username) >= 0) return true;
    if (DEMO_NAMES.indexOf(u.name) >= 0) return true;
    return false;
  }
  /* 扫描：不改动任何数据，只返回分类清单 */
  function scanJunk() {
    const users = (state && state.db && state.db.users) || [];
    const recs = (state && state.db && state.db.records) || [];
    const cnt = {}; recs.forEach(r => { cnt[r.clerkId] = (cnt[r.clerkId] || 0) + 1; });
    const demo = [], noRecord = [], dupName = [];
    const nameMap = {};
    users.forEach(u => {
      const isDemo = isDemoUser(u);
      const n = cnt[u.id] || 0;
      const item = { id: u.id, name: u.name, username: u.username, role: u.role, records: n, reason: demoReason(u) };
      if (isDemo) demo.push(item);
      else if (n === 0) noRecord.push(item);
      const nm = (u.name || '').trim();
      if (nm) { nameMap[nm] = (nameMap[nm] || 0) + 1; }
    });
    Object.keys(nameMap).forEach(nm => {
      if (nameMap[nm] > 1) {
        dupName.push({ name: nm, count: nameMap[nm], ids: users.filter(u => (u.name || '').trim() === nm).map(u => u.id) });
      }
    });
    const staleStore = {};
    recs.forEach(r => {
      const s = getStore(r.storeId);
      if (s && r.storeName && r.storeName !== s.name) staleStore[r.storeName] = (staleStore[r.storeName] || 0) + 1;
    });
    const demoStores = (state.db.stores || []).filter(s => DEMO_STORE_NAMES.indexOf(s.name) >= 0).map(s => ({ id: s.id, name: s.name }));
    return { demo, noRecord, dupName, staleStoreNames: staleStore, demoStores, total: users.length };
  }
  /* 清理：按 id 列表打墓碑并 publish（不可逆，调用方必须先让用户确认） */
  function removeUsersByIds(ids) {
    const me = getCurrentUser();
    const set = new Set(ids || []);
    const before = (state.db.users || []).length;
    const removed = (state.db.users || []).filter(u => set.has(u.id) && !(me && u.id === me.id) && u.role !== 'boss');
    const dropIds = new Set(removed.map(u => u.id));
    state.db.users = (state.db.users || []).filter(u => !dropIds.has(u.id));
    state.db.deleted = state.db.deleted || {}; state.db.deleted.users = state.db.deleted.users || {};
    removed.forEach(u => { state.db.deleted.users[u.id] = Date.now(); });
    publishState();
    return { ok: true, removed: removed.length, before, after: state.db.users.length, names: removed.map(u => u.name) };
  }

  /* 强制把本机数据推到线上，用于抢救「本机数据比线上新」的情况 */
  function forcePushLocal(opts) {
    if (!state) return false;
    buildOutgoing();                       // 同样先自检：本机落后的部分会先从线上补回，不会误伤
    const sent = publishAll();             // 3 家全发，任意一家通就算成功
    if (sent > 0) unsynced = false;
    return sent > 0;
  }
  /* 供「数据体检」展示：最近一次上传前自检情况 */
  function getGuardInfo() {
    return {
      hasRemote: !!remoteShadow,
      remoteVer: remoteShadowVer || 0,
      remoteRecords: (remoteShadow && remoteShadow.records || []).length,
      healed: lastGuard ? lastGuard.missing : 0,
      healedAt: lastGuard ? lastGuard.ts : 0
    };
  }

  return {
    init, getRoom, isConnected, getCurrentUser, login, logout, changePassword, resetPassword,
    getDB, computeSummary, accessibleStores, filterRecords, filterUsers, accessibleRegions, getStore, findSubCategory, calcCommission, publicUser,
    addRegion, deleteRegion, addStore, updateStore, deleteStore, addUser, updateUser, deleteUser, addRecord, updateRecord, deleteRecord,
    addCategory, renameCategory, deleteCategory, setSubs, buildExportRows, exportXLSX, exportMembers,
    buildMonthlySheets, exportMonthlyReport, reportFileName,
    addMember, updateMember, rechargeMember, deleteMember, getMembers,
    getSyncInfo, forcePushLocal, getGuardInfo, scanJunk, removeUsersByIds, getUnsyncedInfo, sendHello,
    packPayload, unpackPayload, getPayloadInfo,
    splitPayload, publishPayload, onManifest, onPart, baseTopic, partTopic
  };
  /* 供界面/运维查看：当前这份数据压完有多大、离上限还有多远 */
  function getPayloadInfo() {
    if (!state) return { raw: 0, packed: 0, packedKB: 0, parts: 0, over: false, limit: SAFE_MAX };
    const raw = JSON.stringify(state).length;
    const packed = packPayload(state).length;
    const parts = packed > SAFE_MAX ? Math.ceil(packed / CHUNK) : 1;
    /* over 的含义变了：分片后不再会「传不出去」，而是片数过多容易丢片 */
    return { raw, packed, packedKB: Math.round(packed / 1024), parts, over: packed > SAFE_MAX, limit: SAFE_MAX };
  }
})();
