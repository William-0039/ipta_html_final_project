/* 餐食規劃與記帳月曆：本機優先，Firebase Realtime Database 可用時同步。 */
const LOCAL_STORAGE_KEY = "meal_planner_data_v2";
const LEGACY_STORAGE_KEY = "meal_planner_data";
const USER_ID_STORAGE_KEY = "meal_planner_user_id";

function generateUserId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `u_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `u_${Date.now().toString(36)}_${randomPart}`;
}

function getOrCreateUserId() {
  try {
    const existing = localStorage.getItem(USER_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{6,80}$/.test(existing)) {
      return existing;
    }
    const created = generateUserId();
    localStorage.setItem(USER_ID_STORAGE_KEY, created);
    return created;
  } catch (error) {
    console.warn("無法存取使用者 ID，改用本次工作階段 ID：", error);
    return generateUserId();
  }
}

function resolveBaseRtdbPath() {
  const raw = String(window.ENV?.RTDB_ROOT_PATH || "meal_planner_users/demo_user")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  if (!raw) return "meal_planner_users";
  if (raw.endsWith("/demo_user")) {
    return raw.slice(0, -"/demo_user".length) || "meal_planner_users";
  }
  return raw;
}

const CURRENT_USER_ID = getOrCreateUserId();
const RTDB_ROOT_PATH = `${resolveBaseRtdbPath()}/${CURRENT_USER_ID}`;

const firebaseBridge = window.mealPlannerFirebase || null;
const firebaseDb = firebaseBridge?.db || null;
const rtdbSdk = firebaseBridge?.sdk || null;
const FIREBASE_CONFIGURED = Boolean(firebaseDb && rtdbSdk?.ref && rtdbSdk?.get && rtdbSdk?.set);

const CATEGORIES = [
  { key: "breakfast", label: "早餐" },
  { key: "lunch", label: "午餐" },
  { key: "dinner", label: "晚餐" },
  { key: "extra", label: "額外" }
];
const TYPE_LABELS = {
  breakfast: "僅早餐",
  main: "午晚餐",
  extra: "額外點心",
  all: "全時段皆可"
};

const defaultRestaurants = [
  {
    id: "rest_1", name: "水木學生餐廳", meals: [
      { id: "m_101", name: "總匯三明治＋紅茶", price: 55, calories: 420, type: "breakfast" },
      { id: "m_102", name: "起司蛋餅", price: 40, calories: 310, type: "breakfast" },
      { id: "m_103", name: "雞腿便當（三樣菜）", price: 95, calories: 780, type: "main" },
      { id: "m_104", name: "招牌滷肉飯＋貢丸湯", price: 75, calories: 650, type: "main" }
    ]
  },
  {
    id: "rest_2", name: "小吃部／連鎖快餐", meals: [
      { id: "m_201", name: "豚骨拉麵", price: 130, calories: 720, type: "main" },
      { id: "m_202", name: "鍋貼 10 顆＋酸辣湯", price: 90, calories: 690, type: "all" },
      { id: "m_203", name: "麥香雞套餐", price: 115, calories: 810, type: "all" }
    ]
  },
  {
    id: "rest_3", name: "校園超商與飲料店", meals: [
      { id: "m_301", name: "御飯糰＋無糖豆漿", price: 58, calories: 340, type: "breakfast" },
      { id: "m_302", name: "珍珠奶茶（微糖）", price: 55, calories: 410, type: "extra" },
      { id: "m_303", name: "鹽酥雞拼盤", price: 85, calories: 580, type: "extra" }
    ]
  }
];

const today = new Date();
const state = {
  currentYear: today.getFullYear(),
  currentMonth: today.getMonth(), // JavaScript 的月份從 0 開始
  restaurants: [],
  schedules: {}
};

let dragPayload = null;
let droppedSuccessfully = false;
let activeModalDate = null;
let firebaseReady = false;
let saveQueue = Promise.resolve();
let localEditVersion = 0;
let firebaseAttemptId = 0;
let toastTimer = null;

function byId(id) { return document.getElementById(id); }
function cloneData(value) {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}
function formatDateKey(year, month, day) {
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
function formatMoney(value) { return Math.round(Number(value) || 0).toLocaleString("zh-TW"); }
function makeEmptyDay() {
  return { slots: { breakfast: [null], lunch: [null], dinner: [null], extra: [null] }, note: "" };
}

function normalizeMeal(meal) {
  if (!meal || typeof meal !== "object") return null;
  return {
    id: String(meal.id || `meal_${Date.now()}`),
    name: String(meal.name || "未命名餐點"),
    price: Math.max(0, Number(meal.price) || 0),
    calories: Math.max(0, Number(meal.calories) || 0),
    type: Object.hasOwn(TYPE_LABELS, meal.type) ? meal.type : "all",
    restaurantName: String(meal.restaurantName || "")
  };
}
function normalizeRestaurants(restaurants) {
  if (!Array.isArray(restaurants)) return cloneData(defaultRestaurants);
  return restaurants.map((restaurant, index) => ({
    id: String(restaurant.id || `restaurant_${index}_${Date.now()}`),
    name: String(restaurant.name || "未命名餐廳"),
    meals: Array.isArray(restaurant.meals) ? restaurant.meals.map(normalizeMeal).filter(Boolean) : []
  }));
}
// 比對 id 合併預設餐廳與餐點：只補上缺少的新項目，不覆蓋使用者既有修改與自訂項目。
function mergeDefaultRestaurants(restaurants) {
  const merged = cloneData(restaurants);
  const restaurantById = new Map(merged.map((restaurant) => [restaurant.id, restaurant]));
  let changed = false;

  for (const defaultRestaurant of defaultRestaurants) {
    const existing = restaurantById.get(defaultRestaurant.id);
    if (!existing) {
      const normalized = {
        id: String(defaultRestaurant.id),
        name: String(defaultRestaurant.name || "未命名餐廳"),
        meals: Array.isArray(defaultRestaurant.meals)
          ? defaultRestaurant.meals.map(normalizeMeal).filter(Boolean)
          : []
      };
      merged.push(normalized);
      restaurantById.set(normalized.id, normalized);
      changed = true;
      continue;
    }

    if (!Array.isArray(existing.meals)) existing.meals = [];
    const existingMealIds = new Set(existing.meals.map((meal) => meal.id));
    for (const defaultMeal of defaultRestaurant.meals || []) {
      const normalizedMeal = normalizeMeal(defaultMeal);
      if (!normalizedMeal || existingMealIds.has(normalizedMeal.id)) continue;
      existing.meals.push(normalizedMeal);
      existingMealIds.add(normalizedMeal.id);
      changed = true;
    }
  }

  return { restaurants: merged, changed };
}
function normalizeSchedules(schedules) {
  if (!schedules || typeof schedules !== "object" || Array.isArray(schedules)) return {};
  const normalized = {};
  for (const [date, rawDay] of Object.entries(schedules)) {
    const source = rawDay && typeof rawDay === "object" ? rawDay : {};
    const rawSlots = source.slots && typeof source.slots === "object" ? source.slots : {};
    const slots = {};
    for (const category of CATEGORIES) {
      const rawCategorySlots = rawSlots[category.key];
      // Realtime Database 有時會把含有 null 空格的陣列讀成以數字為 key 的物件。
      // 同時支援一般陣列與 {"0": ..., "1": ...} 格式，避免空格或已排餐項目遺失。
      let sourceSlots;
      if (Array.isArray(rawCategorySlots)) {
        sourceSlots = rawCategorySlots;
      } else if (rawCategorySlots && typeof rawCategorySlots === "object") {
        sourceSlots = Object.keys(rawCategorySlots)
          .filter((key) => /^\\d+$/.test(key))
          .sort((a, b) => Number(a) - Number(b))
          .map((key) => rawCategorySlots[key]);
      } else {
        sourceSlots = [null];
      }
      slots[category.key] = sourceSlots.length ? sourceSlots.map(normalizeMeal) : [null];
    }
    normalized[date] = { slots, note: String(source.note || "") };
  }
  return normalized;
}
function ensureDayData(dateStr) {
  if (!state.schedules[dateStr]) state.schedules[dateStr] = makeEmptyDay();
  const day = state.schedules[dateStr];
  if (!day.slots || typeof day.slots !== "object") day.slots = {};
  for (const category of CATEGORIES) {
    if (!Array.isArray(day.slots[category.key]) || day.slots[category.key].length === 0) day.slots[category.key] = [null];
  }
  if (typeof day.note !== "string") day.note = "";
  return day;
}
function setSyncStatus(message, mode = "local") {
  const badge = byId("sync-status");
  badge.textContent = message;
  badge.className = `sync-badge ${mode}`;
  badge.title = `目前專屬儲存路徑：${RTDB_ROOT_PATH}`;
}
function showToast(message) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2600);
}

function loadLocalData() {
  try {
    // 優先讀新版 key；找不到時相容原本程式使用的 meal_planner_data。
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      const { restaurants, changed } = mergeDefaultRestaurants(normalizeRestaurants(parsed.restaurants));
      state.restaurants = restaurants;
      state.schedules = normalizeSchedules(parsed.schedules);
      if (changed) persistLocalData();
      return;
    }
  } catch (error) {
    console.warn("讀取本機資料失敗，改用預設資料：", error);
    showToast("本機資料格式異常，已載入預設資料。 ");
  }
  state.restaurants = cloneData(defaultRestaurants);
  state.schedules = {};
}
function persistLocalData() {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({
      restaurants: state.restaurants,
      schedules: state.schedules,
      updatedAt: new Date().toISOString()
    }));
  } catch (error) {
    console.error("本機儲存失敗：", error);
    showToast("本機儲存失敗，請檢查瀏覽器儲存空間。 ");
  }
}
function getMonthDates(year, month) {
  const count = new Date(year, month + 1, 0).getDate();
  return Array.from({ length: count }, (_, index) => formatDateKey(year, month, index + 1));
}
function totalForDate(dateStr) {
  const day = state.schedules[dateStr];
  let cost = 0;
  let calories = 0;
  if (!day?.slots) return { cost, calories };
  for (const category of CATEGORIES) {
    for (const meal of day.slots[category.key] || []) {
      if (meal) {
        cost += Number(meal.price) || 0;
        calories += Number(meal.calories) || 0;
      }
    }
  }
  return { cost, calories };
}
function totalForMonth(year = state.currentYear, month = state.currentMonth) {
  return getMonthDates(year, month).reduce((total, dateStr) => total + totalForDate(dateStr).cost, 0);
}

async function writeCloudSnapshot(snapshot) {
  if (!FIREBASE_CONFIGURED || !firebaseReady) return;
  const targetRef = rtdbSdk.ref(firebaseDb, RTDB_ROOT_PATH);
  await rtdbSdk.set(targetRef, {
    restaurants: snapshot.restaurants,
    schedules: snapshot.schedules,
    updatedAt: new Date().toISOString()
  });
}

function saveData() {
  localEditVersion += 1;
  persistLocalData();

  if (!firebaseReady) return Promise.resolve();

  const snapshot = {
    restaurants: cloneData(state.restaurants),
    schedules: cloneData(state.schedules)
  };

  saveQueue = saveQueue
    .catch(() => undefined)
    .then(() => writeCloudSnapshot(snapshot))
    .then(() => setSyncStatus("☁️ Realtime Database 已同步", "cloud"))
    .catch((error) => {
      console.error("Realtime Database 寫入失敗：", error);
      setSyncStatus("💾 本機已儲存／雲端同步失敗", "local");
      showToast("雲端同步失敗，資料仍保存在本機；請查看 Console。");
    });

  return saveQueue;
}

async function connectFirebase() {
  if (!FIREBASE_CONFIGURED) {
    setSyncStatus("💾 本機模式（Realtime Database 尚未初始化）", "local");
    return;
  }

  const attemptId = ++firebaseAttemptId;
  const editVersionAtStart = localEditVersion;
  setSyncStatus("☁️ 正在連接 Realtime Database…", "connecting");

  try {
    const targetRef = rtdbSdk.ref(firebaseDb, RTDB_ROOT_PATH);
    const snapshot = await rtdbSdk.get(targetRef);

    // 如果使用者在讀取雲端期間已編輯資料，保留本機最新內容並上傳，
    // 不用較舊的雲端資料覆蓋使用者剛做的修改。
    if (attemptId !== firebaseAttemptId) return;

    let cloudNeedsUpdate = !snapshot.exists() || localEditVersion !== editVersionAtStart;

    if (snapshot.exists() && localEditVersion === editVersionAtStart) {
      const remote = snapshot.val() || {};
      const { restaurants, changed } = mergeDefaultRestaurants(normalizeRestaurants(remote.restaurants));
      state.restaurants = restaurants;
      state.schedules = normalizeSchedules(remote.schedules);
      if (changed) cloudNeedsUpdate = true;
      persistLocalData();
      renderSidebar();
      renderCalendar();
    }

    // 首次使用、雲端節點不存在、補入新版預設餐點，或連線期間本機已被修改時，
    // 將目前資料寫入該使用者的專屬 Realtime Database 節點。
    if (cloudNeedsUpdate) {
      await rtdbSdk.set(targetRef, {
        restaurants: state.restaurants,
        schedules: state.schedules,
        updatedAt: new Date().toISOString()
      });
    }

    if (attemptId !== firebaseAttemptId) return;
    firebaseReady = true;
    setSyncStatus("☁️ Realtime Database 已同步", "cloud");
  } catch (error) {
    firebaseReady = false;
    console.error("Realtime Database 連線失敗：", error);
    setSyncStatus("💾 本機模式（雲端連線失敗，請看 Console）", "local");
  }
}

function canMealFitCategory(meal, categoryKey) {
  if (!meal) return false;
  if (meal.type === "all") return true;
  if (meal.type === "breakfast") return categoryKey === "breakfast";
  if (meal.type === "main") return categoryKey === "lunch" || categoryKey === "dinner";
  if (meal.type === "extra") return categoryKey === "extra";
  return false;
}

function createMealBlock(meal, restaurantName) {
  const block = document.createElement("div");
  block.className = "meal-block";
  block.draggable = true;
  block.dataset.type = meal.type;
  const top = document.createElement("div");
  top.className = "meal-block-top";
  const name = document.createElement("span");
  name.className = "meal-name";
  name.textContent = meal.name;
  const price = document.createElement("span");
  price.className = "meal-price";
  price.textContent = `$${formatMoney(meal.price)}`;
  top.append(name, price);
  const meta = document.createElement("div");
  meta.className = "meal-block-meta";
  const calories = document.createElement("span");
  calories.textContent = `🔥 ${formatMoney(meal.calories)} kcal`;
  const type = document.createElement("span");
  type.className = "tag-badge";
  type.textContent = TYPE_LABELS[meal.type] || TYPE_LABELS.all;
  meta.append(calories, type);
  block.append(top, meta);
  block.title = `${meal.name}｜$${meal.price}｜${meal.calories} kcal｜${restaurantName}`;
  block.addEventListener("dragstart", (event) => {
    droppedSuccessfully = false;
    dragPayload = { source: "library", meal: { ...meal, restaurantName } };
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", meal.id);
  });
  return block;
}

function renderSidebar() {
  const list = byId("restaurant-list");
  list.replaceChildren();
  if (state.restaurants.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-library-message";
    empty.textContent = "目前沒有餐廳，請先新增餐廳集合。";
    list.appendChild(empty);
    return;
  }
  for (const restaurant of state.restaurants) {
    const group = document.createElement("section");
    group.className = "restaurant-group";
    const heading = document.createElement("div");
    heading.className = "restaurant-title";
    const title = document.createElement("span");
    title.textContent = `🏪 ${restaurant.name}`;
    const count = document.createElement("span");
    count.className = "restaurant-count";
    count.textContent = `${restaurant.meals.length} 項`;
    heading.append(title, count);
    const blocks = document.createElement("div");
    blocks.className = "meal-blocks-container";
    if (restaurant.meals.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty-meals-message";
      empty.textContent = "尚未新增餐點";
      blocks.appendChild(empty);
    } else {
      restaurant.meals.forEach((meal) => blocks.appendChild(createMealBlock(meal, restaurant.name)));
    }
    group.append(heading, blocks);
    list.appendChild(group);
  }
}

function createPlacedMeal(meal, dateStr, categoryKey, slotIndex) {
  const placed = document.createElement("div");
  placed.className = "placed-block";
  placed.draggable = true;
  placed.title = `${meal.name}（$${meal.price}／${meal.calories} kcal）\n拖出月曆範圍後放開即可刪除`;
  const name = document.createElement("span");
  name.className = "block-name";
  name.textContent = meal.name;
  const price = document.createElement("span");
  price.className = "block-price";
  price.textContent = `$${formatMoney(meal.price)}`;
  placed.append(name, price);
  placed.addEventListener("dragstart", (event) => {
    droppedSuccessfully = false;
    dragPayload = { source: "calendar", fromDate: dateStr, fromCat: categoryKey, fromIdx: slotIndex, meal: { ...meal } };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", meal.id);
  });
  placed.addEventListener("dragend", async () => {
    if (!droppedSuccessfully && dragPayload?.source === "calendar") {
      const { fromDate, fromCat, fromIdx } = dragPayload;
      const sourceDay = ensureDayData(fromDate);
      if (sourceDay.slots[fromCat][fromIdx]) {
        sourceDay.slots[fromCat][fromIdx] = null;
        dragPayload = null;
        renderCalendar();
        await saveData();
        showToast("已移除餐點。 ");
      }
    }
    dragPayload = null;
  });
  return placed;
}

function renderDayCard(dayNumber, dateStr, todayStr) {
  const dayData = ensureDayData(dateStr);
  const card = document.createElement("article");
  card.className = `day-card${dateStr === todayStr ? " today" : ""}`;
  card.dataset.date = dateStr;

  const top = document.createElement("div");
  top.className = "day-top";
  const dateLabel = document.createElement("span");
  dateLabel.className = "day-number";
  dateLabel.textContent = `${dayNumber} 日`;
  const infoButton = document.createElement("button");
  infoButton.type = "button";
  infoButton.className = "info-btn";
  infoButton.textContent = "i";
  infoButton.title = "查看當日花費、熱量與備註";
  infoButton.setAttribute("aria-label", `${dateStr} 的資訊`);
  infoButton.addEventListener("click", () => openDayInfoModal(dateStr));
  top.append(dateLabel, infoButton);
  card.appendChild(top);

  for (const category of CATEGORIES) {
    const slots = dayData.slots[category.key];
    const categoryElement = document.createElement("section");
    categoryElement.className = "meal-category";
    const categoryHeader = document.createElement("div");
    categoryHeader.className = "cat-header";
    const label = document.createElement("span");
    label.className = "cat-label";
    label.textContent = category.label;
    const controls = document.createElement("div");
    controls.className = "cat-controls";

    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.className = "slot-ctrl-btn add-slot";
    addButton.textContent = "+";
    addButton.title = `增加${category.label}欄位`;
    addButton.setAttribute("aria-label", `增加${category.label}欄位`);
    addButton.addEventListener("click", async () => {
      dayData.slots[category.key].push(null);
      renderCalendar();
      await saveData();
    });

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "slot-ctrl-btn rem-slot";
    removeButton.textContent = "−";
    removeButton.title = `移除一個空白${category.label}欄位`;
    removeButton.setAttribute("aria-label", `減少${category.label}欄位`);
    removeButton.disabled = !(slots.length > 1 && slots.includes(null));
    removeButton.addEventListener("click", async () => {
      const emptyIndex = dayData.slots[category.key].lastIndexOf(null);
      if (dayData.slots[category.key].length > 1 && emptyIndex >= 0) {
        dayData.slots[category.key].splice(emptyIndex, 1);
        renderCalendar();
        await saveData();
      }
    });
    controls.append(addButton, removeButton);
    categoryHeader.append(label, controls);
    categoryElement.appendChild(categoryHeader);
    const slotsContainer = document.createElement("div");
    slotsContainer.className = "slots-container";

    slots.forEach((meal, slotIndex) => {
      const slot = document.createElement("div");
      slot.className = `drop-slot${meal ? " filled" : ""}`;
      slot.addEventListener("dragover", (event) => {
        event.preventDefault();
        if (dragPayload) event.dataTransfer.dropEffect = dragPayload.source === "library" ? "copy" : "move";
        slot.classList.add("magnet-active");
      });
      slot.addEventListener("dragleave", (event) => {
        if (!slot.contains(event.relatedTarget)) slot.classList.remove("magnet-active");
      });
      //----------------------------------------------------------------------------------
      slot.addEventListener("drop", async (event) => {
        event.preventDefault();
        slot.classList.remove("magnet-active");
        if (!dragPayload) return;
        const payload = dragPayload;
        if (!canMealFitCategory(payload.meal, category.key)) {
          // 無效放置不可視為拖出月曆刪除，原位置需保留。
          droppedSuccessfully = true;
          showToast(`「${payload.meal.name}」不適用於${category.label}。`);
          return;
        }
        droppedSuccessfully = true;
        if (payload.source === "calendar") {
          const sourceDay = ensureDayData(payload.fromDate);
          sourceDay.slots[payload.fromCat][payload.fromIdx] = null;
        }
        dayData.slots[category.key][slotIndex] = { ...payload.meal };
        dragPayload = null;
        renderCalendar();
        await saveData();
      });
      //------------------------------------------------------------------------------------
      if (meal) slot.appendChild(createPlacedMeal(meal, dateStr, category.key, slotIndex));
      slotsContainer.appendChild(slot);
    });
    categoryElement.appendChild(slotsContainer);
    card.appendChild(categoryElement);
  }
  return card;
}

function renderCalendar() {
  const grid = byId("calendar-grid");
  grid.replaceChildren();
  const year = state.currentYear;
  const month = state.currentMonth;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstWeekday = new Date(year, month, 1).getDay(); // 0 為週日，對應表頭
  const now = new Date();
  const todayStr = formatDateKey(now.getFullYear(), now.getMonth(), now.getDate());
  byId("current-month-label").textContent = `${year} 年 ${month + 1} 月`;

  // 依該月實際需要顯示 5 或 6 週，日期與星期由 Date 自動計算，閏年亦適用。
  const weekCount = Math.ceil((firstWeekday + daysInMonth) / 7);
  const cellCount = weekCount * 7;
  grid.style.setProperty("--week-count", weekCount);
  for (let index = 0; index < cellCount; index += 1) {
    const dayNumber = index - firstWeekday + 1;
    if (dayNumber < 1 || dayNumber > daysInMonth) {
      const empty = document.createElement("div");
      empty.className = "day-card empty-day";
      empty.setAttribute("aria-hidden", "true");
      grid.appendChild(empty);
    } else {
      const dateStr = formatDateKey(year, month, dayNumber);
      grid.appendChild(renderDayCard(dayNumber, dateStr, todayStr));
    }
  }
  const monthlyTotal = totalForMonth(year, month);
  byId("monthly-total-cost").textContent = formatMoney(monthlyTotal);
  byId("daily-avg-cost").textContent = formatMoney(monthlyTotal / daysInMonth);
}

function openModal(modalId) { byId(modalId).classList.remove("hidden"); }
function closeModal(modal) { modal.classList.add("hidden"); }
function openDayInfoModal(dateStr) {
  activeModalDate = dateStr;
  const day = ensureDayData(dateStr);
  const totals = totalForDate(dateStr);
  byId("modal-date-title").textContent = `${dateStr} 飲食與花費統計`;
  byId("modal-day-cost").textContent = formatMoney(totals.cost);
  byId("modal-day-cal").textContent = formatMoney(totals.calories);
  byId("day-note-input").value = day.note || "";
  const breakdown = byId("modal-day-breakdown");
  breakdown.replaceChildren();
  for (const category of CATEGORIES) {
    const line = document.createElement("div");
    const heading = document.createElement("strong");
    heading.textContent = `${category.label}：`;
    const items = (day.slots[category.key] || []).filter(Boolean)
      .map((meal) => `${meal.name}（$${formatMoney(meal.price)}，${formatMoney(meal.calories)} kcal）`);
    line.append(heading, document.createTextNode(items.length ? items.join("、") : "無紀錄"));
    breakdown.appendChild(line);
  }
  openModal("day-info-modal");
}

function buildAutoPlanTargets(year, month, overwrite) {
  const targets = [];
  for (const dateStr of getMonthDates(year, month)) {
    const day = ensureDayData(dateStr);
    for (const categoryKey of ["breakfast", "lunch", "dinner"]) {
      if (overwrite || !day.slots[categoryKey][0]) targets.push({ dateStr, categoryKey });
    }
  }
  return targets;
}

async function runAutoPlan() {
  const budget = Number(byId("monthly-budget-input").value);
  const overwrite = byId("overwrite-existing-check").checked;
  if (!Number.isFinite(budget) || budget <= 0) {
    alert("請輸入大於 0 的有效預算金額。");
    return;
  }

  const allMeals = state.restaurants.flatMap((restaurant) =>
    restaurant.meals.map((meal) => ({ ...meal, restaurantName: restaurant.name }))
  );
  const pools = {
    breakfast: allMeals.filter((meal) => meal.type === "breakfast" || meal.type === "all"),
    lunch: allMeals.filter((meal) => meal.type === "main" || meal.type === "all"),
    dinner: allMeals.filter((meal) => meal.type === "main" || meal.type === "all")
  };
  for (const [category, pool] of Object.entries(pools)) {
    if (!pool.length) {
      const label = category === "breakfast" ? "早餐" : category === "lunch" ? "午餐" : "晚餐";
      alert(`餐點庫中沒有適用於「${label}」的餐點，請先新增餐點。`);
      return;
    }
  }

  const { currentYear: year, currentMonth: month } = state;
  const targets = buildAutoPlanTargets(year, month, overwrite);
  const targetKeys = new Set(targets.map((target) => `${target.dateStr}|${target.categoryKey}|0`));
  let fixedCost = 0;
  for (const dateStr of getMonthDates(year, month)) {
    const day = ensureDayData(dateStr);
    for (const category of CATEGORIES) {
      day.slots[category.key].forEach((meal, index) => {
        if (meal && !targetKeys.has(`${dateStr}|${category.key}|${index}`)) fixedCost += Number(meal.price) || 0;
      });
    }
  }
  if (fixedCost > budget) {
    alert(`目前不會被覆蓋的餐點已花費 $${formatMoney(fixedCost)}，高於預算 $${formatMoney(budget)}。請提高預算或勾選覆蓋現有餐點。`);
    return;
  }

  const cheapest = Object.fromEntries(Object.entries(pools).map(([category, pool]) => [
    category, Math.min(...pool.map((meal) => Number(meal.price) || 0))
  ]));
  const minimumNeeded = fixedCost + targets.reduce((sum, target) => sum + cheapest[target.categoryKey], 0);
  if (minimumNeeded > budget) {
    alert(`依目前餐點庫，完成安排至少需要 $${formatMoney(minimumNeeded)}，超過預算 $${formatMoney(budget)}。原本餐表沒有變更。`);
    return;
  }

  // 在選取每一餐時保留後續餐點的最低費用，因此最後總額一定不會超出預算。
  let remaining = budget - fixedCost;
  const plan = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const minimumForLater = targets.slice(index + 1).reduce((sum, later) => sum + cheapest[later.categoryKey], 0);
    const affordable = pools[target.categoryKey]
      .filter((meal) => (Number(meal.price) || 0) <= remaining - minimumForLater)
      .sort((a, b) => a.price - b.price);
    if (!affordable.length) {
      alert("目前餐點價格組合無法在預算內完成安排，原本餐表沒有變更。");
      return;
    }
    const pickFrom = Math.max(1, Math.ceil(affordable.length * 0.65));
    const chosen = affordable[Math.floor(Math.random() * pickFrom)];
    plan.push({ ...target, meal: { ...chosen } });
    remaining -= Number(chosen.price) || 0;
  }

  for (const item of plan) ensureDayData(item.dateStr).slots[item.categoryKey][0] = item.meal;
  closeModal(byId("auto-plan-modal"));
  renderCalendar();
  await saveData();
  const finalCost = totalForMonth(year, month);
  alert(`✨ 排餐完成！本月預計總花費為 $${formatMoney(finalCost)}，未超過預算 $${formatMoney(budget)}。你仍可自行拖曳調整。`);
}

function bindEvents() {
  byId("prev-month-btn").addEventListener("click", () => {
    state.currentMonth -= 1;
    if (state.currentMonth < 0) { state.currentMonth = 11; state.currentYear -= 1; }
    renderCalendar();
  });
  byId("next-month-btn").addEventListener("click", () => {
    state.currentMonth += 1;
    if (state.currentMonth > 11) { state.currentMonth = 0; state.currentYear += 1; }
    renderCalendar();
  });
  byId("clear-month-btn").addEventListener("click", async () => {
    if (!confirm("確定要清空本月份已安排的所有餐點嗎？備註會保留。")) return;
    for (const dateStr of getMonthDates(state.currentYear, state.currentMonth)) {
      const note = state.schedules[dateStr]?.note || "";
      state.schedules[dateStr] = makeEmptyDay();
      state.schedules[dateStr].note = note;
    }
    renderCalendar();
    await saveData();
  });

  document.querySelectorAll(".close-modal-btn").forEach((button) => {
    button.addEventListener("click", () => closeModal(button.closest(".modal")));
  });
  document.querySelectorAll(".modal").forEach((modal) => {
    modal.addEventListener("click", (event) => { if (event.target === modal) closeModal(modal); });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") document.querySelectorAll(".modal:not(.hidden)").forEach(closeModal);
  });

  byId("save-note-btn").addEventListener("click", async () => {
    if (!activeModalDate) return;
    ensureDayData(activeModalDate).note = byId("day-note-input").value;
    closeModal(byId("day-info-modal"));
    await saveData();
    showToast("當日備註已儲存。");
  });

  byId("add-restaurant-btn").addEventListener("click", () => {
    byId("new-restaurant-name").value = "";
    openModal("add-restaurant-modal");
    byId("new-restaurant-name").focus();
  });
  byId("confirm-add-restaurant-btn").addEventListener("click", async () => {
    const name = byId("new-restaurant-name").value.trim();
    if (!name) { alert("請輸入餐廳名稱。"); return; }
    state.restaurants.push({ id: `rest_${Date.now()}`, name, meals: [] });
    closeModal(byId("add-restaurant-modal"));
    renderSidebar();
    await saveData();
    showToast(`已新增餐廳「${name}」。`);
  });
  byId("new-restaurant-name").addEventListener("keydown", (event) => {
    if (event.key === "Enter") byId("confirm-add-restaurant-btn").click();
  });

  byId("add-meal-btn").addEventListener("click", () => {
    if (!state.restaurants.length) { alert("請先新增至少一間餐廳。"); return; }
    const select = byId("new-meal-restaurant");
    select.replaceChildren();
    state.restaurants.forEach((restaurant) => {
      const option = document.createElement("option");
      option.value = restaurant.id;
      option.textContent = restaurant.name;
      select.appendChild(option);
    });
    byId("new-meal-name").value = "";
    byId("new-meal-price").value = "65";
    byId("new-meal-cal").value = "450";
    byId("new-meal-type").value = "all";
    openModal("add-meal-modal");
    byId("new-meal-name").focus();
  });
  byId("confirm-add-meal-btn").addEventListener("click", async () => {
    const restaurantId = byId("new-meal-restaurant").value;
    const name = byId("new-meal-name").value.trim();
    const priceInput = byId("new-meal-price").value;
    const caloriesInput = byId("new-meal-cal").value;
    const price = Number(priceInput);
    const calories = Number(caloriesInput);
    const type = byId("new-meal-type").value;
    if (!name) { alert("請輸入餐點名稱。"); return; }
    if (priceInput === "" || !Number.isFinite(price) || price < 0 || caloriesInput === "" || !Number.isFinite(calories) || calories < 0) {
      alert("價格與熱量請輸入大於或等於 0 的有效數字。");
      return;
    }
    const restaurant = state.restaurants.find((item) => item.id === restaurantId);
    if (!restaurant) { alert("找不到所選餐廳，請重新開啟新增餐點視窗。"); return; }
    restaurant.meals.push({ id: `meal_${Date.now()}`, name, price, calories, type });
    closeModal(byId("add-meal-modal"));
    renderSidebar();
    await saveData();
    showToast(`已新增餐點「${name}」。`);
  });
  byId("auto-plan-modal-btn").addEventListener("click", () => openModal("auto-plan-modal"));
  byId("run-auto-plan-btn").addEventListener("click", runAutoPlan);
}

async function init() {
  // 本機資料先載入並顯示，不等待 Firebase，避免主畫面一直卡在「連線中」。
  loadLocalData();
  renderSidebar();
  renderCalendar();
  bindEvents();
  if (!FIREBASE_CONFIGURED) {
    setSyncStatus("💾 本機模式（尚未設定 Firebase）", "local");
    return;
  }

  // 最多等待 12 秒；雲端逾時時退回本機模式，頁面操作不會被阻塞。
  let timeoutId;
  try {
    await Promise.race([
      connectFirebase(),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("Firebase 連線逾時（12 秒）")), 12000); })
    ]);
  } catch (error) {
    firebaseAttemptId += 1; // 讓逾時後才回應的舊連線流程失效
    firebaseReady = false;
    console.warn(error.message);
    setSyncStatus("💾 本機模式（雲端連線逾時）", "local");
  } finally {
    clearTimeout(timeoutId);
  }
}

init().catch((error) => {
  console.error("應用程式啟動失敗：", error);
  setSyncStatus("本機模式（啟動時發生錯誤）", "local");
  showToast("啟動時發生錯誤，請開啟瀏覽器開發者工具查看 Console。");
});
