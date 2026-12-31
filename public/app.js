const $ = function (selector) { return document.querySelector(selector); };

let authMode = "login";
let currentUser = null;
let currentGroup = null;

const dashboardGreetingMessages = [
  "Welcome, {username}!",
  "Good flying, {username}?",
  "Good day, {username}!",
  "Batteries charged, {username}?"
];
let dashboardGreetingIndex = 0;

try {
  const savedGreetingIndex = Number.parseInt(localStorage.getItem("flyers-greeting-cycle"), 10);
  if (Number.isInteger(savedGreetingIndex) && savedGreetingIndex >= 0 &&
      savedGreetingIndex < dashboardGreetingMessages.length) {
    dashboardGreetingIndex = savedGreetingIndex;
  }
  localStorage.setItem(
    "flyers-greeting-cycle",
    String((dashboardGreetingIndex + 1) % dashboardGreetingMessages.length)
  );
} catch (_error) {}

function renderDashboardGreeting(username) {
  const greeting = dashboardGreetingMessages[dashboardGreetingIndex] || dashboardGreetingMessages[0];
  const element = $("#dashboard-greeting");
  if (element) element.textContent = greeting.replace("{username}", username || "pilot");
}
let selectedPlanes = [];
let flightHangarPlanes = [];
let adminFlyingSpots = [];
let adminMonthlyChallenges = [];
let challengeData = null;
let pendingCoverRequest = null;
let flightPlanesLoadToken = 0;
let flightPlaneLoadTimer = null;
let selectedPhotoBase64 = "";
let selectedFunPhotoBase64 = "";
let selectedHangarPhotoBase64 = "";
let selectedAvatarBase64 = "";
let activeHangarUserId = null;
let activeHangarUsername = "";
let activeHangarIsMine = true;
let feedState = {
  posts: [],
  hasMore: false,
  nextCursor: null,
  loading: false
};

let toastTimer = null;
let feedPollTimer = null;

function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function localDate() {
  const now = new Date();
  return now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") +
    "-" + String(now.getDate()).padStart(2, "0");
}

function showMessage(element, message, success) {
  element.textContent = message || "";
  element.classList.toggle("success", Boolean(success));
}

function toast(message) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { element.classList.remove("visible"); }, 3000);
}

async function api(path, options) {
  const settings = options || {};
  const headers = new Headers(settings.headers || {});
  if (settings.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    method: settings.method || "GET",
    headers: headers,
    body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
    credentials: "same-origin"
  });
  let data = {};
  try { data = await response.json(); } catch (_error) { data = {}; }
  if (!response.ok) throw new Error(data.error || "The request could not be completed.");
  return data;
}

function setBusy(button, busy, busyText) {
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.disabled = true;
    button.textContent = busyText;
  } else {
    button.disabled = false;
    button.textContent = button.dataset.originalText || button.textContent;
  }
}
function applyTheme(theme, savePreference) {
  const selected = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = selected;
  const isDark = selected === "dark";
  $("#theme-toggle").setAttribute("aria-pressed", String(isDark));
  $("#theme-toggle").setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
  $("#theme-toggle-icon").textContent = isDark ? "☀" : "☾";
  $("#theme-toggle-label").textContent = isDark ? "Light mode" : "Dark mode";
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", isDark ? "#111a22" : "#f3f6f8");
  if (savePreference) {
    try { localStorage.setItem("flyers-theme", selected); } catch (_error) {}
  }
}

function initializeTheme() {
  let savedTheme = "light";
  try {
    savedTheme = localStorage.getItem("flyers-theme") || "light";
  } catch (_error) {}
  applyTheme(savedTheme, false);
}


function setAuthMode(mode) {
  authMode = mode;
  const register = mode === "register";
  $("#login-tab").classList.toggle("active", !register);
  $("#register-tab").classList.toggle("active", register);
  $("#login-tab").setAttribute("aria-selected", String(!register));
  $("#register-tab").setAttribute("aria-selected", String(register));
  $("#auth-title").textContent = register ? "Create your account" : "Welcome back";
  $("#auth-subtitle").textContent = register
    ? "Choose a username and password to join the flight journal."
    : "Sign in to view the group flight feed.";
  $("#auth-submit").textContent = register ? "Create account" : "Sign in";
  $("#auth-password").setAttribute("autocomplete", register ? "new-password" : "current-password");
  $("#password-help").textContent = register ? "Use at least 6 characters." : "Enter your account password.";
  showMessage($("#auth-message"), "", false);
}

function showSignedOut() {
  stopFeedPolling();
  currentUser = null;
  currentGroup = null;
  challengeData = null;
  activeHangarUserId = null;
  activeHangarUsername = "";
  activeHangarIsMine = true;
  selectedHangarPhotoBase64 = "";
  clearFunPhoto();
  selectedAvatarBase64 = "";
  $("#auth-section").hidden = false;
  $("#group-setup-section").hidden = true;
  $("#app-section").hidden = true;
  $("#account-area").hidden = true;
  $("#group-tab").hidden = true;
  $("#admin-tab").hidden = true;
  $("#auth-form").reset();
  setAuthMode("login");
}

function showSignedIn(user) {
  currentUser = user;
  const hasGroup = Boolean(user.groupId);
  $("#auth-section").hidden = true;
  $("#group-setup-section").hidden = hasGroup;
  $("#app-section").hidden = !hasGroup || !currentGroup;
  $("#account-area").hidden = false;
  $("#account-name").textContent = user.username;
  renderDashboardGreeting(user.username);
  $("#group-tab").hidden = !hasGroup;
  $("#admin-tab").hidden = !hasGroup || !user.isAdmin;
  renderTopbarAvatar(user.avatarBase64 || "", user.username);
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value + "T00:00:00");
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(date);
}

function formatTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit"
  }).format(date);
}

function avatarMarkup(base64, username, className) {
  const initial = username ? username.slice(0, 1).toUpperCase() : "?";
  if (base64) {
    return '<img class="' + className + '" src="data:image/jpeg;base64,' +
      escapeHtml(base64) + '" alt="' + escapeHtml(username || "Group member") + ' profile picture">';
  }
  return '<span class="' + className + ' avatar-fallback" aria-hidden="true">' +
    escapeHtml(initial) + '</span>';
}

function spotLabel(post) {
  const labels = {
    chill_guy: "Chill Guy",
    unc_road: "Unc Road",
    sports_park: "Sports Park",
    shore_cliffs: "Shore Cliffs",
    other: post.otherSpot || "Other spot"
  };
  if (typeof post.spot === "string" && post.spot.indexOf("custom:") === 0) {
    return post.spot.slice(7);
  }
  return labels[post.spot] || "Flying spot";
}

function renderFunPost(post) {
  const photo = post.photoBase64
    ? '<div class="post-photo-wrap fun-post-photo-wrap"><img class="post-photo" src="data:image/jpeg;base64,' +
      escapeHtml(post.photoBase64) + '" alt="Photo shared by ' + escapeHtml(post.username) + '" loading="lazy"></div>'
    : "";
  const text = post.description
    ? '<p class="fun-post-text">' + escapeHtml(post.description) + '</p>'
    : "";
  return '<article class="post-card fun-post-card" data-post-id="' + escapeHtml(post.id) + '">' +
    '<header class="post-header fun-post-header">' +
      '<div class="post-author">' +
        avatarMarkup(post.avatarBase64 || "", post.username, "avatar") +
        '<div class="post-author-copy"><strong>' + escapeHtml(post.username) + '</strong>' +
        '<small><span class="community-post-tag">✦ COMMUNITY POST</span></small></div>' +
      '</div>' +
      '<time class="post-time" datetime="' + escapeHtml(post.createdAt) + '">' +
        escapeHtml(formatTimestamp(post.createdAt)) + '</time>' +
    '</header>' +
    photo +
    '<div class="fun-post-body">' + text + '</div>' +
  '</article>';
}

function renderPost(post) {
  if (post.postType === "fun") return renderFunPost(post);
  const photo = post.photoBase64
    ? '<div class="post-photo-wrap"><img class="post-photo" src="data:image/jpeg;base64,' +
      escapeHtml(post.photoBase64) + '" alt="RC plane at ' + escapeHtml(spotLabel(post)) + '" loading="lazy"></div>'
    : "";
  const planes = Array.isArray(post.planes) ? post.planes : [];
  const initial = post.username ? post.username.slice(0, 1).toUpperCase() : "?";
  const description = post.description
    ? '<p class="post-description">' + escapeHtml(post.description) + "</p>"
    : "";
  return '<article class="post-card" data-post-id="' + escapeHtml(post.id) + '">' +
    '<header class="post-header">' +
      '<div class="post-author">' +
        avatarMarkup(post.avatarBase64 || "", post.username, "avatar") +
        '<div class="post-author-copy"><strong>' + escapeHtml(post.username) + '</strong>' +
        '<small>Flight date: ' + escapeHtml(formatDate(post.flightDate)) + "</small></div>" +
      "</div>" +
      '<time class="post-time" datetime="' + escapeHtml(post.createdAt) + '">' +
        escapeHtml(formatTimestamp(post.createdAt)) + "</time>" +
    "</header>" +
    photo +
    '<div class="post-body">' +
      '<div class="post-meta"><span class="post-chip flight-kind">✈ FLIGHT LOG</span><span class="post-chip spot">⌖ ' + escapeHtml(spotLabel(post)) +
      '</span><span class="post-chip">✈ ' + planes.length + (planes.length === 1 ? " plane" : " planes") + "</span>" +
      (post.alsoForUsername ? '<span class="post-chip cover-credit">✦ Also counted for ' + escapeHtml(post.alsoForUsername) + '</span>' : '') +
      '</div>' +
      '<p class="post-plane-label">Aircraft flown</p><div class="post-planes">' +
        planes.map(function (plane) { return '<span class="post-plane">' + escapeHtml(plane) + "</span>"; }).join("") +
      "</div>" + description +
    "</div>" +
  "</article>";
}

function renderFeed() {
  const list = $("#feed-list");
  if (!feedState.posts.length) {
    list.innerHTML = '<div class="feed-empty"><strong>No posts yet</strong>Share a completed flight log or add a fun post for your group.</div>';
  } else {
    list.innerHTML = feedState.posts.map(renderPost).join("");
  }
  $("#load-older-button").hidden = !feedState.hasMore;
  $("#feed-end").hidden = !feedState.posts.length;
}

async function loadFeed(older) {
  if (feedState.loading) return;
  if (older && (!feedState.hasMore || !feedState.nextCursor)) return;

  feedState.loading = true;
  $("#feed-loading").hidden = !older;
  $("#load-older-button").disabled = true;
  showMessage($("#feed-message"), "", false);

  const scroller = $("#feed-scroller");
  const oldHeight = scroller.scrollHeight;
  const oldTop = scroller.scrollTop;

  try {
    let path = "/api/feed";
    if (older && feedState.nextCursor) {
      const query = new URLSearchParams({
        beforeCreatedAt: feedState.nextCursor.createdAt,
        beforeId: feedState.nextCursor.id
      });
      path += "?" + query.toString();
    }

    const result = await api(path);
    const chronological = result.posts.slice().reverse();
    if (older) {
      feedState.posts = chronological.concat(feedState.posts);
    } else {
      feedState.posts = chronological;
    }
    feedState.hasMore = Boolean(result.hasMore);
    feedState.nextCursor = result.nextCursor;
    renderFeed();

    requestAnimationFrame(function () {
      if (older) {
        scroller.scrollTop = oldTop + (scroller.scrollHeight - oldHeight);
      } else {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
  } catch (error) {
    showMessage($("#feed-message"), error.message, false);
  } finally {
    feedState.loading = false;
    $("#feed-loading").hidden = true;
    $("#load-older-button").disabled = false;
  }
}

async function loadMyLogs() {
  showMessage($("#my-logs-message"), "", false);
  try {
    const [dashboard, result] = await Promise.all([
      api("/api/dashboard"),
      api("/api/feed?mine=1")
    ]);
    $("#stat-posts").textContent = String(dashboard.totalPosts);
    $("#stat-days").textContent = String(dashboard.flyingDays);
    $("#stat-planes").textContent = String(dashboard.uniquePlanes);
    if (!result.posts.length) {
      $("#my-posts-list").innerHTML = '<div class="feed-empty"><strong>Your flight log is empty</strong>Use Log flight to add your first completed session.</div>';
    } else {
      $("#my-posts-list").innerHTML = result.posts.map(renderPost).join("");
    }
  } catch (error) {
    showMessage($("#my-logs-message"), error.message, false);
  }
}


function renderAdminFlyingSpots(spots) {
  adminFlyingSpots = Array.isArray(spots) ? spots.slice(0, 20) : [];
  $("#admin-flying-spot-count").textContent = String(adminFlyingSpots.length);
  $("#admin-flying-spots-list").innerHTML = adminFlyingSpots.length
    ? adminFlyingSpots.map(function (name, index) {
        return '<span class="admin-spot-chip">' + escapeHtml(name) +
          '<button type="button" data-remove-flying-spot="' + index +
          '" aria-label="Remove ' + escapeHtml(name) + '">×</button></span>';
      }).join("")
    : '<p class="muted">No group flying spots yet. Add the places your group uses above.</p>';
}

function fillAdminMonthlyChallengeForm() {
  const select = $("#admin-monthly-challenge-month");
  const title = $("#admin-monthly-challenge-title");
  const description = $("#admin-monthly-challenge-description");
  const save = $("#admin-monthly-challenge-save");
  if (!select || !title || !description || !save) return;
  const monthNumber = Number(select.value || 1);
  const month = adminMonthlyChallenges.find(function (item) { return Number(item.monthNumber) === monthNumber; });
  title.value = month ? (month.title || "") : "";
  description.value = month ? (month.description || "") : "";
  const canEdit = Boolean(month && month.canEdit);
  title.disabled = !canEdit;
  description.disabled = !canEdit;
  select.disabled = adminMonthlyChallenges.length === 0;
  save.disabled = !canEdit;
  $("#admin-monthly-challenge-help").textContent = month
    ? (formatDate(month.startDate) + " – " + formatDate(month.endDate) +
      (canEdit ? " · This month's activity can be changed." : " · This month is locked from further edits.") +
      " · " + Number(month.completedCount || 0) + " participant(s) completed.")
    : "Schedule the 52-week challenge first to configure its 12 monthly activities.";
}

function renderAdminMonthlyChallenges(monthlyChallenges) {
  adminMonthlyChallenges = Array.isArray(monthlyChallenges) ? monthlyChallenges : [];
  const container = $("#admin-monthly-challenge-list");
  if (!container) return;
  if (!adminMonthlyChallenges.length) {
    container.innerHTML = '<p class="muted">Monthly challenges will appear here after the 52-week challenge is scheduled.</p>';
    $("#admin-monthly-challenge-month").disabled = true;
  } else {
    $("#admin-monthly-challenge-month").disabled = false;
    container.innerHTML = adminMonthlyChallenges.map(function (month) {
      const label = month.title ? escapeHtml(month.title) : "No challenge set yet";
      const completed = Number(month.completedCount || 0);
      const editLabel = month.canEdit ? "Edit" : "View";
      return '<article class="admin-monthly-challenge-row">' +
        '<div class="admin-monthly-challenge-copy"><strong>Month ' + month.monthNumber + ' · ' +
        escapeHtml(formatDate(month.startDate)) + ' – ' + escapeHtml(formatDate(month.endDate)) +
        '</strong><small>' + label + ' · ' + completed + ' completed</small></div>' +
        '<button class="button button-quiet button-small" type="button" data-edit-monthly-challenge="' + month.monthNumber + '">' + editLabel + '</button></article>';
    }).join("");
  }
  fillAdminMonthlyChallengeForm();
}
function renderAdminOverview(data) {
  renderAdminFlyingSpots(data.flyingSpots || []);
  const challenge = data.challenge || { status: "not_started" };
  const labels = {
    not_started: "Not started",
    scheduled: "Scheduled",
    active: "Active",
    ended: "Ended"
  };
  const start = challenge.startDate ? formatDate(challenge.startDate) : "";
  const end = challenge.endDate ? formatDate(challenge.endDate) : "";
  const progress = data.progress || {};
  let detail = "The challenge has not started. Choose a start date to open 52 weekly periods, each seven days long.";
  if (challenge.status === "scheduled") {
    detail = "The 52-week challenge starts " + start + " and runs through " + end + ". Each week is a seven-day period.";
  } else if (challenge.status === "active") {
    detail = "Week " + (progress.currentWeek || 1) + " of 52 · Started " + start + " · Ends " + end +
      ". Log one safe flight during each seven-day week. A flight may also cover one other member.";
  } else if (challenge.status === "ended") {
    const ended = challenge.endedAt ? formatDate(challenge.endedAt) : end;
    detail = ended
      ? "The challenge ended " + ended + ". Completed and missed weeks remain available below."
      : "All 52 weeks of the challenge have finished. Final progress is shown below.";
    if (progress.weeksNotRun) detail += " " + progress.weeksNotRun + " future week(s) were not run and are not counted as missed.";
  }
  $("#admin-challenge-status").textContent = labels[challenge.status] || "Not started";
  $("#admin-challenge-status").dataset.status = challenge.status || "not_started";
  $("#admin-challenge-detail").textContent = detail;
  if (!$("#admin-challenge-start-date").value || challenge.startDate) {
    $("#admin-challenge-start-date").value = challenge.startDate || localDate();
  }
  const underway = challenge.status === "active" || challenge.status === "scheduled";
  $("#admin-start-challenge-button").hidden = underway;
  $("#admin-start-challenge-button").textContent =
    challenge.status === "ended" ? "Restart 52-week challenge" : "Start 52-week challenge";
  $("#admin-end-challenge-button").hidden = !underway;
  renderAdminMonthlyChallenges(data.monthlyChallenges || []);

  const posts = Array.isArray(data.posts) ? data.posts : [];
  $("#admin-post-count").textContent = String(posts.length);
  $("#admin-posts-list").innerHTML = posts.length
    ? posts.map(function (post) {
        const isFunPost = post.postType === "fun";
        const typeLabel = isFunPost ? "Fun post" : "Flight log · " + spotLabel(post);
        const dateLabel = isFunPost ? "Community post" : formatDate(post.flight_date);
        const description = post.description ? " · " + escapeHtml(post.description.slice(0, 90)) : "";
        return '<div class="admin-list-row">' +
          '<div class="admin-list-copy"><strong>' + escapeHtml(post.username) + ' · ' +
          escapeHtml(typeLabel) + '</strong><small>' + escapeHtml(dateLabel) +
          ' · ' + escapeHtml(formatTimestamp(post.created_at)) + description + '</small></div>' +
          '<div class="admin-list-actions"><button class="button button-quiet danger-button" type="button" data-admin-delete-post="' +
          escapeHtml(post.id) + '">Delete</button></div></div>';
      }).join("")
    : '<p class="muted">There are no community posts to manage.</p>';

  const users = Array.isArray(data.users) ? data.users : [];
  $("#admin-user-count").textContent = String(users.length);
  $("#admin-users-list").innerHTML = users.length
    ? users.map(function (user) {
        const isOwner = user.role === "owner";
        const isAdmin = user.role === "admin";
        const mayKick = !isOwner && (!isAdmin || currentUser.groupRole === "owner") && user.id !== currentUser.id;
        const action = mayKick
          ? '<div class="admin-list-actions"><button class="button button-quiet danger-button" type="button" data-admin-user-action="kick" data-admin-user-id="' +
            escapeHtml(user.id) + '" data-admin-user-name="' + escapeHtml(user.username) + '">Kick</button></div>'
          : '<span class="admin-protected-label">' + (isOwner ? "Group owner" : "Administrator") + '</span>';
        const status = isOwner ? "Group owner" : (isAdmin ? "Administrator" : "Member");
        return '<div class="admin-list-row"><div class="admin-list-copy"><strong>' +
          escapeHtml(user.username) + '</strong><small>' + escapeHtml(status) + ' · ' +
          escapeHtml(String(user.postCount)) + ' posts · Joined ' +
          escapeHtml(formatDate((user.createdAt || "").slice(0, 10))) +
          '</small></div>' + action + '</div>';
      }).join("")
    : '<p class="muted">There are no members in this group.</p>';
}

async function loadAdminPanel() {
  if (!currentUser) return;
  showMessage($("#admin-message"), "Checking administrator access…", false);
  try {
    // Refresh the session identity from the Worker before loading protected data.
    const session = await api("/api/me");
    if (!session.user) {
      showSignedOut();
      showMessage($("#auth-message"), "Your session expired. Please sign in again.", false);
      return;
    }

    currentUser = session.user;
    $("#account-name").textContent = currentUser.username;
    renderDashboardGreeting(currentUser.username);
    $("#admin-tab").hidden = !currentUser.isAdmin;

    if (!currentUser.isAdmin) {
      $("#admin-view").hidden = true;
      switchView("feed");
      showMessage(
        $("#feed-message"),
        "Your account does not have administrator access in this group.",
        false
      );
      return;
    }

    const data = await api("/api/admin/overview");
    renderAdminOverview(data);
    await loadChallengeData();
    showMessage($("#admin-message"), "", false);
  } catch (error) {
    const message = error && error.message ? error.message : "The administrator dashboard could not be loaded.";
    showMessage($("#admin-message"), message, false);
    if (message.toLowerCase().includes("administrator") && message.toLowerCase().includes("username")) {
      try {
        const session = await api("/api/me");
        if (session.user) {
          currentUser = session.user;
          $("#admin-tab").hidden = !currentUser.isAdmin;
        }
      } catch (_sessionError) {}
    }
  }
}



function renderGroupPanel(group) {
  currentGroup = group;
  $("#app-section").hidden = false;
  $("#dashboard-group-name").textContent = group.name;
  $("#group-heading").textContent = "Your flight crew";
  $("#group-subtitle").textContent = group.isOwner
    ? "You're the owner of this group. Invite friends and manage its settings."
    : (group.canManage ? "You're a group administrator. You can help manage the crew." : "Your group home, invite code, and flight crew.");
  $("#group-role-badge").textContent = group.isOwner ? "Owner" : (group.role === "admin" ? "Administrator" : "Member");
  $("#group-invite-code").textContent = group.inviteCode;
  $("#group-member-count").textContent = group.memberCount + (group.memberCount === 1 ? " participant" : " participants");
  $("#group-member-limit").textContent = "Limit: " + group.maxMembers;
  $("#group-owner-settings").hidden = !group.isOwner;
  $("#group-regenerate-code").hidden = !group.isOwner;
  $("#group-leave-button").hidden = group.isOwner;
  $("#group-owner-transfer-note").hidden = !group.isOwner;
  $("#group-settings-name").value = group.name;
  $("#group-settings-limit").value = group.maxMembers;

  const members = Array.isArray(group.members) ? group.members : [];
  $("#group-members-count").textContent = String(members.length);
  $("#group-members-list").innerHTML = members.map(function (member) {
    const isSelf = member.id === currentUser.id;
    const roleLabel = member.role === "owner" ? "Owner" : (member.role === "admin" ? "Administrator" : "Member");
    let adminActions = "";
    if (!isSelf && group.isOwner && member.role !== "owner") {
      const nextRole = member.role === "admin" ? "member" : "admin";
      const roleText = member.role === "admin" ? "Remove admin" : "Make admin";
      adminActions = '<div class="group-member-admin-actions">' +
        '<button class="button button-quiet button-small" type="button" data-group-role="' + nextRole +
        '" data-group-user-id="' + escapeHtml(member.id) + '" data-group-user-name="' + escapeHtml(member.username) + '">' +
        roleText + '</button>' +
        '<button class="button button-quiet button-small" type="button" data-group-transfer-owner="' + escapeHtml(member.id) +
        '" data-group-user-name="' + escapeHtml(member.username) + '">Transfer owner</button>' +
        '<button class="button button-quiet button-small danger-button" type="button" data-group-kick="' + escapeHtml(member.id) +
        '" data-group-user-name="' + escapeHtml(member.username) + '">Remove</button></div>';
    } else if (!isSelf && group.canManage && member.role === "member") {
      adminActions = '<div class="group-member-admin-actions"><button class="button button-quiet button-small danger-button" type="button" data-group-kick="' +
        escapeHtml(member.id) + '" data-group-user-name="' + escapeHtml(member.username) + '">Remove</button></div>';
    }
    return '<article class="group-member-card">' +
      '<div class="group-member-identity">' +
        avatarMarkup(member.avatarBase64 || "", member.username, "group-member-avatar") +
        '<div class="group-member-copy"><strong>' + escapeHtml(member.username) + '</strong>' +
          '<span class="group-member-role" data-role="' + escapeHtml(member.role) + '">' + escapeHtml(roleLabel) + '</span></div>' +
      '</div>' +
      '<button class="button button-primary group-member-hangar" type="button" data-group-view-hangar="' +
        escapeHtml(member.id) + '" data-group-view-hangar-name="' + escapeHtml(member.username) + '">View Hangar</button>' +
      adminActions +
    '</article>';
  }).join("");

  const banned = Array.isArray(group.bannedUsers) ? group.bannedUsers : [];
  $("#group-bans-panel").hidden = !group.isOwner || !banned.length;
  $("#group-bans-list").innerHTML = banned.map(function (person) {
    return '<div class="admin-list-row"><div class="admin-list-copy"><strong>' +
      escapeHtml(person.username) + '</strong><small>Removed ' + escapeHtml(formatTimestamp(person.bannedAt)) +
      '</small></div><div class="admin-list-actions"><button class="button button-quiet" type="button" data-group-unban="' +
      escapeHtml(person.id) + '" data-group-user-name="' + escapeHtml(person.username) + '">Restore</button></div></div>';
  }).join("");
}

function challengeWeekIndexForDate(challenge, dateValue) {
  if (!challenge || !challenge.startDate || !dateValue) return -1;
  const start = Date.parse(challenge.startDate + "T00:00:00.000Z");
  const date = Date.parse(dateValue + "T00:00:00.000Z");
  if (!Number.isFinite(start) || !Number.isFinite(date) || date < start) return -1;
  const index = Math.floor((date - start) / 86400000 / 7);
  return index >= 0 && index < 52 ? index : -1;
}

function renderMonthlyChallenges(monthlyChallenges) {
  const container = $("#challenge-monthly-list");
  if (!container) return;
  const months = Array.isArray(monthlyChallenges) ? monthlyChallenges : [];
  if (!months.length) {
    container.innerHTML = '<p class="muted">Monthly challenges will appear here once the administrator schedules the 52-week challenge.</p>';
    return;
  }
  const statusLabels = { current: "Current month", upcoming: "Upcoming", finished: "Finished", not_run: "Not run" };
  container.innerHTML = months.map(function (month) {
    const title = month.title ? '<h4>' + escapeHtml(month.title) + '</h4>' : '<h4 class="monthly-challenge-unset">Challenge not set yet</h4>';
    const description = month.description
      ? '<p class="monthly-challenge-description">' + escapeHtml(month.description) + '</p>'
      : '<p class="monthly-challenge-description muted">' + (month.title ? "Your administrator hasn't added extra details." : "An administrator will choose this month's activity.") + '</p>';
    const completedBy = Array.isArray(month.completedBy) ? month.completedBy : [];
    const completedNames = completedBy.map(function (person) { return escapeHtml(person.username); }).join(", ");
    const completedCount = Number(month.completedCount || 0);
    const completionText = completedCount + " participant" + (completedCount === 1 ? "" : "s") + " completed";
    const button = month.canComplete
      ? '<button class="button button-small ' + (month.completedByMe ? 'button-quiet' : 'button-primary') + '" type="button" data-month-completion="' + month.monthNumber + '" data-next-completed="' + (month.completedByMe ? "false" : "true") + '">' + (month.completedByMe ? "Undo completion" : "Mark complete") + '</button>'
      : "";
    return '<article class="monthly-challenge-card monthly-challenge-' + escapeHtml(month.periodStatus || "upcoming") + '">' +
      '<div class="monthly-challenge-topline"><strong>Month ' + month.monthNumber + '</strong><span class="monthly-challenge-status">' + escapeHtml(statusLabels[month.periodStatus] || "Upcoming") + '</span></div>' +
      '<p class="monthly-challenge-dates">' + escapeHtml(formatDate(month.startDate)) + ' – ' + escapeHtml(formatDate(month.endDate)) + '</p>' +
      title + description +
      '<div class="monthly-challenge-footer"><div><strong>' + escapeHtml(completionText) + '</strong>' + (completedNames ? '<small>Completed by: ' + completedNames + '</small>' : '') + '</div>' + button + '</div></article>';
  }).join("");
}

function renderChallengeProgress(data) {
  const challenge = data.challenge || { status: "not_started" };
  const progress = data.progress || {};
  const labels = { not_started: "Not started", scheduled: "Scheduled", active: "Active", ended: "Ended" };
  const status = $("#challenge-progress-status");
  status.textContent = labels[challenge.status] || "Not started";
  status.dataset.status = challenge.status || "not_started";
  $("#challenge-tab").hidden = challenge.status !== "active" && challenge.status !== "ended";

  const current = challenge.status === "active"
    ? "Week " + (progress.currentWeek || 1) + " / 52"
    : (challenge.status === "scheduled" ? "Starts soon" : (challenge.status === "ended" ? "Finished" : "—"));
  $("#challenge-current-week").textContent = current;
  $("#challenge-weeks-remaining").textContent = String(progress.weeksRemaining == null ? 52 : progress.weeksRemaining);

  const start = challenge.startDate ? formatDate(challenge.startDate) : "";
  const end = challenge.endDate ? formatDate(challenge.endDate) : "";
  let detail = "This group has not started the challenge. An administrator can choose the start date.";
  if (challenge.status === "scheduled") detail = "The challenge starts " + start + ". Each week is a seven-day period.";
  else if (challenge.status === "active") detail = "Week " + (progress.currentWeek || 1) + " is underway. " +
    "The challenge runs " + start + " through " + end + ". Fly only when the location, weather, and conditions are safe.";
  else if (challenge.status === "ended") {
    detail = "The challenge ended " +
      formatDate(challenge.endedAt || challenge.endDate) + ". Final weekly totals are shown below.";
    if (progress.weeksNotRun) detail += " " + progress.weeksNotRun + " future week(s) were not run and are not counted as missed.";
  }
  $("#challenge-progress-detail").textContent = detail;

  const people = Array.isArray(progress.participants) ? progress.participants : [];
  const self = people.find(function (person) { return currentUser && person.id === currentUser.id; });
  $("#challenge-cover-allowance").textContent = self
    ? Math.max(0, 3 - Number(self.coverCount || 0)) + " / 3"
    : "3 / 3";
  $("#challenge-participant-stats").innerHTML = people.length
    ? people.map(function (person) {
        const isSelf = currentUser && person.id === currentUser.id;
        return '<article class="challenge-member-row' + (isSelf ? ' is-self' : '') + '">' +
          '<strong class="challenge-member-name">' + escapeHtml(person.username) + (isSelf ? ' <small>YOU</small>' : '') + '</strong>' +
          '<span><small>Completed</small><b>' + person.weeksCompleted + ' / 52</b></span>' +
          '<span><small>Missed</small><b>' + person.weeksMissed + '</b></span>' +
          '<span><small>Weeks left</small><b>' + person.weeksLeft + '</b></span>' +
          '<span><small>Covered</small><b>' + (person.coverCount || 0) + ' / 3</b></span>' +
        '</article>';
      }).join("")
    : '<p class="muted">No group participants are available yet.</p>';

  renderChallengeRequestPanels(data);
  renderMonthlyChallenges(data.monthlyChallenges || []);
}

function renderCoverForOptions() {
  const field = $("#cover-for-field");
  const select = $("#cover-for-participant");
  if (!field || !select) return;
  const challenge = challengeData && challengeData.challenge;
  const flightDate = $("#post-flight-date").value;
  const weekIndex = challengeWeekIndexForDate(challenge, flightDate);
  const latestDate = challenge && challenge.endedAt && challenge.endedAt < challenge.endDate
    ? challenge.endedAt
    : (challenge ? challenge.endDate : "");
  const eligible = Boolean(
    challenge && (challenge.status === "active" || challenge.status === "ended") &&
    challenge.startDate && flightDate >= challenge.startDate && flightDate <= latestDate &&
    weekIndex >= 0
  );
  if (!eligible) {
    field.hidden = true;
    select.innerHTML = '<option value="">Just me</option>';
    $("#cover-request-context").hidden = !pendingCoverRequest;
    if (pendingCoverRequest) {
      $("#cover-request-context").textContent = "This request is for week " + (pendingCoverRequest.weekIndex + 1) +
        ". Choose a flight date inside that challenge week to count it.";
    }
    return;
  }

  const priorValue = select.value;
  const people = challengeData.progress && Array.isArray(challengeData.progress.participants)
    ? challengeData.progress.participants : [];
  select.innerHTML = '<option value="">Just me</option>' + people
    .filter(function (person) { return (!currentUser || person.id !== currentUser.id) && Number(person.coversRemaining == null ? 3 : person.coversRemaining) > 0; })
    .map(function (person) {
      const alreadyComplete = Array.isArray(person.weekIndices) && person.weekIndices.includes(weekIndex);
      return '<option value="' + escapeHtml(person.id) + '"' + (alreadyComplete ? ' disabled' : '') + '>' +
        escapeHtml(person.username) + (alreadyComplete ? ' · already completed this week' : '') + '</option>';
    }).join("");
  if (pendingCoverRequest && pendingCoverRequest.weekIndex === weekIndex) {
    select.value = pendingCoverRequest.userId;
    $("#cover-request-context").hidden = false;
    $("#cover-request-context").textContent = "You are logging for " + pendingCoverRequest.username +
      " for week " + (pendingCoverRequest.weekIndex + 1) + ". Make sure the flight date above falls within that week.";
  } else {
    $("#cover-request-context").hidden = !pendingCoverRequest;
    if (pendingCoverRequest) {
      $("#cover-request-context").textContent = "This request is for week " + (pendingCoverRequest.weekIndex + 1) +
        ". Change the flight date above to a date in that week to select " + pendingCoverRequest.username + ".";
    }
  }
  if (!pendingCoverRequest && priorValue && Array.from(select.options).some(function (option) {
    return option.value === priorValue && !option.disabled;
  })) select.value = priorValue;
  else if (!pendingCoverRequest || pendingCoverRequest.weekIndex !== weekIndex) select.value = "";
  field.hidden = false;
}

function challengeWeekDates(challenge, weekIndex) {
  if (!challenge || !challenge.startDate || weekIndex < 0) return null;
  const start = new Date(challenge.startDate + "T00:00:00.000Z");
  start.setUTCDate(start.getUTCDate() + weekIndex * 7);
  const end = new Date(start.getTime());
  end.setUTCDate(end.getUTCDate() + 6);
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

function renderChallengeRequestPanels(data) {
  const challenge = data.challenge || { status: "not_started" };
  const progress = data.progress || {};
  const requests = data.requests || { incoming: [], outgoing: [] };
  const people = Array.isArray(progress.participants) ? progress.participants : [];
  const self = people.find(function (person) { return currentUser && person.id === currentUser.id; });
  const coverRemaining = self ? Math.max(0, 3 - Number(self.coverCount || 0)) : 3;
  const target = $("#challenge-request-target");
  const week = $("#challenge-request-week");
  if (!target || !week) return;

  const previousTarget = target.value;
  const pendingWeeks = new Set((requests.outgoing || [])
    .filter(function (item) { return item.status === "pending"; })
    .map(function (item) { return String(item.weekIndex); }));
  target.innerHTML = '<option value="">Choose a participant</option>' + people
    .filter(function (person) { return !currentUser || person.id !== currentUser.id; })
    .map(function (person) {
      return '<option value="' + escapeHtml(person.id) + '">' + escapeHtml(person.username) + '</option>';
    }).join("");
  if (previousTarget && Array.from(target.options).some(function (item) { return item.value === previousTarget; })) {
    target.value = previousTarget;
  }

  const firstWeek = Math.max(0, Number(progress.currentWeek || 1) - 1);
  const canRequest = challenge.status === "active" && coverRemaining > 0;
  week.innerHTML = '<option value="">Choose a week</option>';
  if (canRequest) {
    for (let index = firstWeek; index < 52; index += 1) {
      const dates = challengeWeekDates(challenge, index);
      const completed = self && Array.isArray(self.weekIndices) && self.weekIndices.includes(index);
      const pending = pendingWeeks.has(String(index));
      if (completed || pending) continue;
      const option = document.createElement("option");
      option.value = String(index + 1);
      option.textContent = "Week " + (index + 1) + (dates ? " · " + formatDate(dates.start) + "–" + formatDate(dates.end) : "");
      week.appendChild(option);
    }
  }
  const canSend = canRequest && week.options.length > 1 && target.options.length > 1;
  $("#challenge-request-form").hidden = !canRequest;
  $("#challenge-request-send").disabled = !canSend;
  $("#challenge-request-help").textContent = coverRemaining > 0
    ? "You can receive shared weekly credit " + coverRemaining + " more time" + (coverRemaining === 1 ? "" : "s") + " during this challenge. You can have one pending request per week."
    : "You've used all three shared-credit allowances for this challenge.";
  if (!canRequest) {
    $("#challenge-request-help").textContent = challenge.status === "ended"
      ? "The challenge has ended, so new cover requests are closed."
      : (challenge.status === "scheduled"
          ? "You can send cover requests once the challenge begins."
          : "You have used all three shared-credit allowances for this challenge.");
  } else if (target.options.length <= 1) {
    $("#challenge-request-help").textContent = "There are no other group participants to ask yet.";
  } else if (week.options.length <= 1) {
    $("#challenge-request-help").textContent = "You already have weekly credit or a pending request for all remaining weeks.";
  }

  const incoming = Array.isArray(requests.incoming) ? requests.incoming : [];
  $("#challenge-incoming-count").textContent = String(incoming.length);
  $("#challenge-incoming-list").innerHTML = incoming.length
    ? incoming.map(function (item) {
        const dates = challengeWeekDates(challenge, item.weekIndex);
        return '<article class="challenge-request-row">' +
          '<div class="challenge-request-copy"><strong>' + escapeHtml(item.requesterUsername) + ' asked you to cover week ' + item.weekNumber + '</strong>' +
          '<small>' + (dates ? escapeHtml(formatDate(dates.start) + " – " + formatDate(dates.end)) : "Weekly flight request") +
          ' · Received ' + escapeHtml(formatTimestamp(item.createdAt)) + '</small></div>' +
          '<div class="challenge-request-actions">' +
            '<button class="button button-primary button-small" type="button" data-log-for-request="' + escapeHtml(item.id) +
            '" data-requester-id="' + escapeHtml(item.requesterId) + '" data-requester-name="' + escapeHtml(item.requesterUsername) +
            '" data-request-week="' + item.weekIndex + '">Log a flight for them</button>' +
            '<button class="button button-quiet button-small" type="button" data-decline-cover-request="' + escapeHtml(item.id) + '">Decline</button>' +
          '</div></article>';
      }).join("")
    : '<p class="muted challenge-no-requests">No one has requested a flight from you.</p>';

  const outgoing = Array.isArray(requests.outgoing) ? requests.outgoing : [];
  const statusLabels = { pending: "Waiting for reply", fulfilled: "Completed", declined: "Declined", cancelled: "Cancelled" };
  $("#challenge-outgoing-list").innerHTML = outgoing.length
    ? outgoing.map(function (item) {
        const dates = challengeWeekDates(challenge, item.weekIndex);
        const action = item.status === "pending"
          ? '<button class="button button-quiet button-small" type="button" data-cancel-cover-request="' + escapeHtml(item.id) + '">Cancel</button>'
          : "";
        return '<article class="challenge-request-row">' +
          '<div class="challenge-request-copy"><strong>' + escapeHtml(item.requestedUsername) + ' · Week ' + item.weekNumber + '</strong>' +
          '<small>' + (dates ? escapeHtml(formatDate(dates.start) + " – " + formatDate(dates.end)) : "Weekly flight request") +
          ' · ' + escapeHtml(statusLabels[item.status] || item.status) + '</small></div>' +
          '<div class="challenge-request-actions">' + action + '</div></article>';
      }).join("")
    : "<p class=\"muted challenge-no-requests\">You haven't sent any requests yet.</p>";
}

async function loadChallengeData() {
  try {
    challengeData = await api("/api/challenge");
    renderChallengeProgress(challengeData);
    renderCoverForOptions();
  } catch (error) {
    $("#challenge-progress-detail").textContent = error.message || "Weekly challenge progress could not be loaded.";
    $("#challenge-participant-stats").innerHTML = "";
    challengeData = null;
    renderCoverForOptions();
    renderMonthlyChallenges([]);
  }
}

async function loadGroupPanel() {
  if (!currentUser || !currentUser.groupId) return;
  showMessage($("#group-message"), "", false);
  $("#group-members-list").innerHTML = '<p class="muted">Loading group members…</p>';
  try {
    const result = await api("/api/group");
    if (!result.group) {
      await checkSession();
      return;
    }
    renderGroupPanel(result.group);
    await loadChallengeData();
  } catch (error) {
    if (currentUser && currentUser.groupId) {
      $("#app-section").hidden = false;
      $("#dashboard-group-name").textContent = currentGroup ? currentGroup.name : "Your group";
    }
    showMessage($("#group-message"), error.message, false);
  }
}

async function createOrJoinGroup(path, body, button, messageElement) {
  setBusy(button, true, path.endsWith("/create") ? "Creating…" : "Joining…");
  showMessage(messageElement, "", false);
  try {
    await api(path, { method: "POST", body: body });
    showMessage(messageElement, "Group ready.", true);
    await checkSession();
    switchView("group");
    toast(path.endsWith("/create") ? "Group created." : "Joined group.");
  } catch (error) {
    showMessage(messageElement, error.message, false);
  } finally {
    setBusy(button, false);
  }
}
function renderTopbarAvatar(base64, username) {
  $("#topbar-avatar").innerHTML = base64
    ? '<img src="data:image/jpeg;base64,' + escapeHtml(base64) + '" alt="">'
    : escapeHtml(username ? username.slice(0, 1).toUpperCase() : "?");
}

function openHangar(userId, username) {
  activeHangarUserId = userId || currentUser.id;
  activeHangarUsername = username || currentUser.username;
  switchView("hangar");
}

function resetHangarPhoto() {
  selectedHangarPhotoBase64 = "";
  $("#hangar-photo").value = "";
  $("#hangar-photo-preview").removeAttribute("src");
  $("#hangar-photo-preview-wrap").hidden = true;
}

function renderHangar(data) {
  activeHangarIsMine = Boolean(data.isMine);
  activeHangarUsername = data.owner.username;
  $("#hangar-title").textContent = activeHangarIsMine ? "My Hangar" : data.owner.username + "'s Hangar";
  $("#hangar-subtitle").textContent = activeHangarIsMine
    ? "Your aircraft collection. Add the RC planes you own."
    : "Aircraft listed by " + data.owner.username + ".";
  $("#hangar-add-panel").hidden = true;
  $("#hangar-add-button").hidden = !activeHangarIsMine;
  $("#hangar-back-button").hidden = activeHangarIsMine;
  const planes = Array.isArray(data.planes) ? data.planes : [];
  if (!planes.length) {
    $("#hangar-list").innerHTML = '<div class="feed-empty"><strong>This Hangar is empty</strong>' +
      (activeHangarIsMine ? "Add an aircraft you own to get started." : "This participant has not listed any aircraft yet.") +
      '</div>';
    return;
  }
  $("#hangar-list").innerHTML = planes.map(function (plane) {
    const photo = plane.photo_base64
      ? '<div class="hangar-photo-wrap"><img src="data:image/jpeg;base64,' +
        escapeHtml(plane.photo_base64) + '" alt="' + escapeHtml(plane.name) + '" loading="lazy"></div>'
      : '<div class="hangar-photo-placeholder"><span>✈</span><small>No photo</small></div>';
    const description = plane.description
      ? '<p class="hangar-plane-description">' + escapeHtml(plane.description) + '</p>'
      : "";
    const remove = activeHangarIsMine
      ? '<button class="text-button" type="button" data-delete-hangar-plane="' + escapeHtml(plane.id) +
        '" data-delete-hangar-name="' + escapeHtml(plane.name) + '">Remove from Hangar</button>'
      : "";
    return '<article class="hangar-card">' + photo +
      '<div class="hangar-card-body"><h3>' + escapeHtml(plane.name) + '</h3>' +
      description + '<div class="hangar-card-footer">' + remove + '</div></div></article>';
  }).join("");
}

async function loadHangar() {
  if (!currentUser) return;
  if (!activeHangarUserId) {
    activeHangarUserId = currentUser.id;
    activeHangarUsername = currentUser.username;
  }
  $("#hangar-list").innerHTML = '<p class="muted">Loading Hangar…</p>';
  showMessage($("#hangar-message"), "", false);
  try {
    const result = await api("/api/hangar?userId=" + encodeURIComponent(activeHangarUserId));
    renderHangar(result);
  } catch (error) {
    $("#hangar-list").innerHTML = "";
    showMessage($("#hangar-message"), error.message, false);
  }
}

async function loadSettings() {
  showMessage($("#settings-message"), "", false);
  try {
    const result = await api("/api/settings");
    selectedAvatarBase64 = result.avatarBase64 || "";
    $("#settings-username").value = result.user.username;
    updateSettingsAvatarPreview();
    currentUser = result.user;
    currentUser.avatarBase64 = selectedAvatarBase64;
    $("#account-name").textContent = currentUser.username;
    renderTopbarAvatar(selectedAvatarBase64, currentUser.username);
    $("#admin-tab").hidden = !currentUser.isAdmin;
  } catch (error) {
    showMessage($("#settings-message"), error.message, false);
  }
}

function updateSettingsAvatarPreview() {
  $("#settings-avatar-preview").innerHTML = selectedAvatarBase64
    ? '<img src="data:image/jpeg;base64,' + escapeHtml(selectedAvatarBase64) + '" alt="">'
    : escapeHtml(currentUser && currentUser.username ? currentUser.username.slice(0, 1).toUpperCase() : "?");
}

async function handleHangarPhotoSelection(file) {
  if (!file) return;
  showMessage($("#hangar-photo-message"), "Preparing photo…", false);
  try {
    const result = await compressPhoto(file, 135000);
    selectedHangarPhotoBase64 = result.base64;
    $("#hangar-photo-preview").src = result.preview;
    $("#hangar-photo-caption").textContent = (file.name || "Aircraft photo") + " · " +
      Math.round(result.sizeBytes / 1024) + " KB";
    $("#hangar-photo-preview-wrap").hidden = false;
    showMessage($("#hangar-photo-message"), "Photo ready.", true);
  } catch (error) {
    resetHangarPhoto();
    showMessage($("#hangar-photo-message"), error.message, false);
  }
}

async function handleAvatarPhotoSelection(file) {
  if (!file) return;
  showMessage($("#settings-avatar-message"), "Preparing picture…", false);
  try {
    const result = await compressPhoto(file, 112000);
    selectedAvatarBase64 = result.base64;
    updateSettingsAvatarPreview();
    showMessage($("#settings-avatar-message"), "Profile picture ready.", true);
  } catch (error) {
    showMessage($("#settings-avatar-message"), error.message, false);
  }
}
function startFeedPolling() {
  if (feedPollTimer) clearInterval(feedPollTimer);
  feedPollTimer = setInterval(function () {
    if (!$("#feed-view").hidden) checkForNewPosts();
  }, 20000);
}

function stopFeedPolling() {
  if (feedPollTimer) clearInterval(feedPollTimer);
  feedPollTimer = null;
}

async function checkForNewPosts() {
  if (feedState.loading || $("#feed-view").hidden) return;
  if (!feedState.posts.length) {
    await loadFeed(false);
    return;
  }
  let newest = feedState.posts[feedState.posts.length - 1];
  let after = { createdAt: newest.createdAt, id: newest.id };
  const incoming = [];
  let pages = 0;

  try {
    while (pages < 4) {
      const query = new URLSearchParams({
        afterCreatedAt: after.createdAt,
        afterId: after.id
      });
      const result = await api("/api/feed?" + query.toString());
      if (!result.posts.length) break;
      incoming.push.apply(incoming, result.posts);
      if (!result.hasMore || !result.nextCursor) break;
      after = result.nextCursor;
      pages += 1;
    }

    if (!incoming.length) return;
    const scroller = $("#feed-scroller");
    const wasNearBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 140;
    feedState.posts = feedState.posts.concat(incoming);
    renderFeed();
    if (wasNearBottom) {
      scroller.scrollTop = scroller.scrollHeight;
      $("#new-posts-bar").hidden = true;
    } else {
      $("#new-posts-button").textContent = incoming.length === 1
        ? "1 new post below ↓"
        : incoming.length + " new posts below ↓";
      $("#new-posts-bar").hidden = false;
    }
  } catch (_error) {
    // Keep the current feed visible; the next poll will retry.
  }
}

function switchView(view) {
  if (view === "admin" && (!currentUser || !currentUser.isAdmin)) view = "feed";
  const isFeed = view === "feed";
  const isMine = view === "mine";
  const isLog = view === "log";
  const isFunPost = view === "fun-post";
  const isHangar = view === "hangar";
  const isSettings = view === "settings";
  const isGroup = view === "group";
  const isChallenge = view === "challenge";
  const isAdminView = view === "admin";
  if (!isLog) {
    flightPlanesLoadToken += 1;
    if (flightPlaneLoadTimer) {
      clearTimeout(flightPlaneLoadTimer);
      flightPlaneLoadTimer = null;
    }
  }
  $("#feed-view").hidden = !isFeed;
  $("#my-logs-view").hidden = !isMine;
  $("#log-view").hidden = !isLog;
  $("#fun-post-view").hidden = !isFunPost;
  $("#hangar-view").hidden = !isHangar;
  $("#settings-view").hidden = !isSettings;
  $("#group-view").hidden = !isGroup;
  $("#challenge-view").hidden = !isChallenge;
  $("#admin-view").hidden = !isAdminView;
  $("#feed-tab").classList.toggle("active", isFeed);
  $("#my-logs-tab").classList.toggle("active", isMine);
  $("#hangar-tab").classList.toggle("active", isHangar);
  $("#settings-tab").classList.toggle("active", isSettings);
  $("#group-tab").classList.toggle("active", isGroup);
  $("#challenge-tab").classList.toggle("active", isChallenge);
  $("#admin-tab").classList.toggle("active", isAdminView);
  $("#feed-tab").toggleAttribute("aria-current", isFeed);
  $("#my-logs-tab").toggleAttribute("aria-current", isMine);
  $("#hangar-tab").toggleAttribute("aria-current", isHangar);
  $("#settings-tab").toggleAttribute("aria-current", isSettings);
  $("#group-tab").toggleAttribute("aria-current", isGroup);
  $("#challenge-tab").toggleAttribute("aria-current", isChallenge);
  $("#admin-tab").toggleAttribute("aria-current", isAdminView);

  if (isFeed) {
    startFeedPolling();
    $("#new-posts-bar").hidden = true;
    if (!feedState.posts.length) loadFeed(false);
    else {
      requestAnimationFrame(function () {
        $("#feed-scroller").scrollTop = $("#feed-scroller").scrollHeight;
      });
      checkForNewPosts();
    }
  } else {
    stopFeedPolling();
  }
  if (isMine) loadMyLogs();
  if (view === "hangar") loadHangar();
  if (view === "settings") loadSettings();
  if (isGroup) loadGroupPanel();
  if (isChallenge) loadChallengeData();
  if (isAdminView) loadAdminPanel();
  if (isLog) {
    selectedPlanes = [];
    renderSelectedPlanes();
    $("#post-flight-date").value = localDate();
    $("#cover-for-participant").value = "";
    showMessage($("#post-message"), "", false);
    showMessage($("#photo-message"), "", false);
    loadFlightPlaneOptions();
    loadFlightSpotOptions();
    loadChallengeData();
  }
  if (isFunPost) {
    showMessage($("#fun-post-message"), "", false);
    showMessage($("#fun-post-photo-message"), "", false);
  }
}

function renderSelectedPlanes() {
  const container = $("#selected-planes");
  if (!selectedPlanes.length) {
    container.textContent = "No aircraft selected yet.";
    container.classList.remove("has-selection");
    return;
  }
  container.textContent = selectedPlanes.length + " of 8 selected · " + selectedPlanes.join(", ");
  container.classList.add("has-selection");
}

function renderFlightPlaneOptions() {
  const container = $("#flight-plane-options");
  if (!flightHangarPlanes.length) {
    container.innerHTML =
      '<div class="flight-plane-empty">' +
        '<strong>Your Hangar is empty</strong>' +
        '<p>Add aircraft to your Hangar first. You can then return here and select the ones you flew.</p>' +
        '<button id="open-hangar-from-log" class="button button-quiet" type="button">Open my Hangar</button>' +
      '</div>';
    return;
  }
  container.innerHTML = flightHangarPlanes.map(function (plane) {
    const isSelected = selectedPlanes.some(function (name) {
      return name.toLowerCase() === String(plane.name || "").toLowerCase();
    });
    const visual = plane.photo_base64
      ? '<img class="flight-plane-thumb" src="data:image/jpeg;base64,' + escapeHtml(plane.photo_base64) + '" alt="">'
      : '<span class="flight-plane-thumb flight-plane-thumb-empty" aria-hidden="true">✈</span>';
    const details = plane.description ? '<small>' + escapeHtml(plane.description) + '</small>' : "";
    return '<label class="flight-plane-option' + (isSelected ? ' selected' : '') + '">' +
      '<input type="checkbox" data-flight-plane="' + escapeHtml(plane.name) + '"' + (isSelected ? ' checked' : '') + '>' +
      visual +
      '<span class="flight-plane-option-copy"><strong>' + escapeHtml(plane.name) + '</strong>' + details + '</span>' +
    '</label>';
  }).join("");
}

function showFlightPlaneLoadError(message) {
  const container = $("#flight-plane-options");
  container.innerHTML =
    '<div class="flight-plane-error-state">' +
      '<strong>Could not load your Hangar</strong>' +
      '<p>' + escapeHtml(message) + '</p>' +
      '<div class="flight-plane-error-actions">' +
        '<button type="button" class="button button-quiet button-small" data-retry-flight-hangar>Try again</button>' +
        '<button type="button" class="button button-primary button-small" id="open-hangar-from-log">Open my Hangar</button>' +
      '</div>' +
    '</div>';
}

async function loadFlightPlaneOptions() {
  if (flightPlaneLoadTimer) {
    clearTimeout(flightPlaneLoadTimer);
    flightPlaneLoadTimer = null;
  }
  if (!currentUser || !currentUser.id) {
    showFlightPlaneLoadError("Your account details aren't available. Please refresh Flyers and sign in again.");
    return;
  }

  const requestToken = ++flightPlanesLoadToken;
  const container = $("#flight-plane-options");
  container.innerHTML = '<p class="muted" data-flight-plane-loading>Loading aircraft from your Hangar…</p>';
  flightHangarPlanes = [];

  // Always replace the loading screen with a useful recovery option if the request stalls.
  flightPlaneLoadTimer = setTimeout(function () {
    if (requestToken !== flightPlanesLoadToken || $("#log-view").hidden) return;
    flightPlanesLoadToken += 1;
    flightPlaneLoadTimer = null;
    showFlightPlaneLoadError("The Hangar request is taking longer than expected. You can retry or open your Hangar directly.");
  }, 10000);

  try {
    const result = await api("/api/hangar?userId=" + encodeURIComponent(currentUser.id));
    if (requestToken !== flightPlanesLoadToken || $("#log-view").hidden) return;
    if (flightPlaneLoadTimer) {
      clearTimeout(flightPlaneLoadTimer);
      flightPlaneLoadTimer = null;
    }
    if (!result.isMine) throw new Error("The server didn't return your Hangar. Please try again.");
    flightHangarPlanes = Array.isArray(result.planes) ? result.planes : [];
    renderFlightPlaneOptions();
  } catch (error) {
    if (requestToken !== flightPlanesLoadToken || $("#log-view").hidden) return;
    if (flightPlaneLoadTimer) {
      clearTimeout(flightPlaneLoadTimer);
      flightPlaneLoadTimer = null;
    }
    showFlightPlaneLoadError(error.message || "Please try loading your Hangar again.");
  }
}

async function loadFlightSpotOptions() {
  const select = $("#flying-spot");
  const message = $("#flying-spot-message");
  const selectedBeforeReload = select.value;
  select.innerHTML = '<option value="">Choose a flying spot</option>';
  showMessage(message, "", false);

  try {
    const result = await api("/api/group/flying-spots");
    const spots = Array.isArray(result.spots) ? result.spots : [];
    spots.forEach(function (name) {
      const option = document.createElement("option");
      option.value = "custom:" + name;
      option.textContent = name;
      select.appendChild(option);
    });
    const otherOption = document.createElement("option");
    otherOption.value = "other";
    otherOption.textContent = "Other";
    select.appendChild(otherOption);

    if (selectedBeforeReload && Array.from(select.options).some(function (option) {
      return option.value === selectedBeforeReload;
    })) {
      select.value = selectedBeforeReload;
    }
    if (!spots.length) {
      showMessage(message, "Your group hasn't added any flying spots yet. You can still choose Other.", false);
    }
  } catch (error) {
    const otherOption = document.createElement("option");
    otherOption.value = "other";
    otherOption.textContent = "Other";
    select.appendChild(otherOption);
    showMessage(message, "Group spots couldn't be loaded. You can still choose Other. " + error.message, false);
  }
}

function clearPhoto() {
  selectedPhotoBase64 = "";
  $("#post-photo").value = "";
  $("#photo-preview-wrap").hidden = true;
  $("#photo-drop").hidden = false;
  $("#photo-preview").removeAttribute("src");
  $("#photo-file-name").textContent = "";
}

function clearFunPhoto() {
  selectedFunPhotoBase64 = "";
  $("#fun-post-photo").value = "";
  $("#fun-post-photo-preview-wrap").hidden = true;
  $("#fun-post-photo-drop").hidden = false;
  $("#fun-post-photo-preview").removeAttribute("src");
  $("#fun-post-photo-file-name").textContent = "";
}

async function handleFunPhotoSelection(file) {
  if (!file) return;
  showMessage($("#fun-post-photo-message"), "Preparing photo…", false);
  try {
    const result = await compressPhoto(file, 315000);
    selectedFunPhotoBase64 = result.base64;
    $("#fun-post-photo-preview").src = result.preview;
    $("#fun-post-photo-file-name").textContent =
      (file.name || "Camera-roll photo") + " · " + Math.round(result.sizeBytes / 1024) + " KB";
    $("#fun-post-photo-preview-wrap").hidden = false;
    $("#fun-post-photo-drop").hidden = true;
    showMessage($("#fun-post-photo-message"), "Photo ready to upload.", true);
  } catch (error) {
    clearFunPhoto();
    showMessage($("#fun-post-photo-message"), error.message, false);
  }
}

async function decodeSelectedImage(file) {
  // Prefer createImageBitmap, which applies the image orientation metadata on
  // supported browsers. Safari's native image decoder also handles HEIC.
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (_firstError) {
      try {
        return await createImageBitmap(file);
      } catch (_secondError) {
        // Fall through to an HTMLImageElement for older mobile browsers.
      }
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    return await new Promise(function (resolve, reject) {
      const image = new Image();
      image.onload = function () { resolve(image); };
      image.onerror = function () {
        reject(new Error("Your browser couldn't read this photo format. Try choosing a JPEG version from your camera roll."));
      };
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function canvasToJpegBlob(canvas, quality) {
  return new Promise(function (resolve, reject) {
    canvas.toBlob(function (blob) {
      if (blob) resolve(blob);
      else reject(new Error("Your browser couldn't convert this photo. Please try another image."));
    }, "image/jpeg", quality);
  });
}

function blobToBase64(blob) {
  return new Promise(function (resolve, reject) {
    const reader = new FileReader();
    reader.onload = function () {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("The photo could not be prepared for upload."));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = function () {
      reject(new Error("The photo could not be prepared for upload."));
    };
    reader.readAsDataURL(blob);
  });
}

async function compressPhoto(file, maximumBlobBytes) {
  if (!file) throw new Error("Choose a photo from your camera roll.");
  const maxBlobBytes = Number.isInteger(maximumBlobBytes) && maximumBlobBytes > 0
    ? maximumBlobBytes : 315000;
  // Some mobile pickers provide an empty or generic MIME type. Do not reject
  // the file based on MIME metadata; attempt to decode it instead.
  if (file.size > 25 * 1024 * 1024) {
    throw new Error("Please choose a photo smaller than 25 MB.");
  }
  if (file.size < 1) throw new Error("That photo appears to be empty.");

  let image;
  try {
    image = await decodeSelectedImage(file);
  } catch (_error) {
    const type = (file.type || "").toLowerCase();
    const extension = (file.name || "").toLowerCase();
    if (type.includes("heic") || type.includes("heif") ||
        extension.endsWith(".heic") || extension.endsWith(".heif")) {
      throw new Error("This browser couldn't open that HEIC photo. Try selecting the photo from your camera roll's Photo Library rather than Browse, or choose a JPEG copy.");
    }
    throw new Error("Your browser couldn't read this photo. Please choose a JPG, PNG, or WebP image from your camera roll.");
  }

  try {
    const originalWidth = image.width || image.naturalWidth;
    const originalHeight = image.height || image.naturalHeight;
    if (!originalWidth || !originalHeight) {
      throw new Error("The selected photo has no readable image dimensions.");
    }
    if (originalWidth * originalHeight > 50000000) {
      throw new Error("That photo has an unusually large resolution. Please choose a smaller camera-roll copy.");
    }

    const maxBase64Length = Math.floor(maxBlobBytes * 4 / 3);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Your browser could not prepare this photo.");

    // Try good quality first, then progressively reduce quality and dimensions
    // until the JPEG fits the D1 row and request limits.
    const maxDimensions = [1600, 1400, 1200, 1000, 850, 720, 600];
    const uniqueDimensions = Array.from(new Set(
      maxDimensions.map(function (maxSide) {
        return Math.min(maxSide, Math.max(originalWidth, originalHeight));
      })
    ));
    const qualities = [0.82, 0.72, 0.62, 0.52, 0.44];
    let lastSize = 0;

    for (const maxSide of uniqueDimensions) {
      const scale = Math.min(1, maxSide / Math.max(originalWidth, originalHeight));
      const width = Math.max(1, Math.round(originalWidth * scale));
      const height = Math.max(1, Math.round(originalHeight * scale));
      canvas.width = width;
      canvas.height = height;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(image, 0, 0, width, height);

      for (const quality of qualities) {
        const blob = await canvasToJpegBlob(canvas, quality);
        lastSize = blob.size;
        if (blob.size > maxBlobBytes) continue;
        const base64 = await blobToBase64(blob);
        if (base64.length <= maxBase64Length) {
          return {
            base64: base64,
            preview: "data:image/jpeg;base64," + base64,
            sizeBytes: blob.size
          };
        }
      }
    }

    throw new Error(
      "This photo is still too large after resizing (" +
      Math.round(lastSize / 1024) + " KB). Please choose a smaller photo."
    );
  } finally {
    if (image && typeof image.close === "function") image.close();
  }
}

async function handlePhotoSelection(file) {
  if (!file) return;
  showMessage($("#photo-message"), "Preparing photo…", false);
  try {
    const result = await compressPhoto(file);
    selectedPhotoBase64 = result.base64;
    $("#photo-preview").src = result.preview;
    $("#photo-file-name").textContent =
      (file.name || "Camera-roll photo") + " · " + Math.round(result.sizeBytes / 1024) + " KB";
    $("#photo-preview-wrap").hidden = false;
    $("#photo-drop").hidden = true;
    showMessage($("#photo-message"), "Photo ready to upload.", true);
  } catch (error) {
    clearPhoto();
    showMessage($("#photo-message"), error.message, false);
  }
}

async function refreshMyStats() {
  try {
    const dashboard = await api("/api/dashboard");
    $("#stat-posts").textContent = String(dashboard.totalPosts);
    $("#stat-days").textContent = String(dashboard.flyingDays);
    $("#stat-planes").textContent = String(dashboard.uniquePlanes);
  } catch (_error) {
    // The view will show an error when its main feed request is made.
  }
}

async function checkSession() {
  try {
    const result = await api("/api/me");
    if (result.user) {
      const previousGroupId = currentUser ? currentUser.groupId : null;
      const nextGroupId = result.user.groupId || null;
      if (previousGroupId !== nextGroupId) {
        currentGroup = null;
        stopFeedPolling();
        feedState = { posts: [], hasMore: false, nextCursor: null, loading: false };
        activeHangarUserId = null;
        activeHangarUsername = "";
        activeHangarIsMine = true;
      }
      showSignedIn(result.user);
      if (!result.user.groupId) {
        showMessage($("#group-setup-message"), "Create a group or enter an invite code to join your friends.", false);
        return;
      }
      await Promise.all([
        loadSettings(),
        refreshMyStats(),
        loadGroupPanel()
      ]);
      switchView("feed");
    } else {
      showSignedOut();
    }
  } catch (error) {
    showSignedOut();
    showMessage($("#auth-message"), error.message, false);
  }
}

$("#login-tab").addEventListener("click", function () { setAuthMode("login"); });
$("#register-tab").addEventListener("click", function () { setAuthMode("register"); });

$("#auth-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const button = $("#auth-submit");
  const message = $("#auth-message");
  showMessage(message, "", false);
  setBusy(button, true, authMode === "register" ? "Creating..." : "Signing in...");
  try {
    const path = authMode === "register" ? "/api/auth/register" : "/api/auth/login";
    await api(path, {
      method: "POST",
      body: {
        username: $("#auth-username").value.trim(),
        password: $("#auth-password").value
      }
    });
    await checkSession();
  } catch (error) {
    showMessage(message, error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#theme-toggle").addEventListener("click", function () {
  const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  applyTheme(current === "dark" ? "light" : "dark", true);
});

$("#logout-button").addEventListener("click", async function () {
  try { await api("/api/auth/logout", { method: "POST", body: {} }); } catch (_error) {}
  feedState = { posts: [], hasMore: false, nextCursor: null, loading: false };
  clearPhoto();
  selectedPlanes = [];
  showSignedOut();
});


$("#challenge-tab").addEventListener("click", function () { switchView("challenge"); });
$("#admin-tab").addEventListener("click", function () { switchView("admin"); });

$("#admin-add-flying-spot-button").addEventListener("click", function () {
  const input = $("#admin-flying-spot-input");
  const name = input.value.trim();
  if (name.length < 2 || name.length > 50) {
    showMessage($("#admin-flying-spots-message"), "Flying spot names must be 2–50 characters.", false);
    input.focus();
    return;
  }
  if (name.toLowerCase() === "other") {
    showMessage($("#admin-flying-spots-message"), "“Other” is already included automatically.", false);
    input.focus();
    return;
  }
  if (adminFlyingSpots.length >= 20) {
    showMessage($("#admin-flying-spots-message"), "A group can have up to 20 custom flying spots.", false);
    return;
  }
  if (adminFlyingSpots.some(function (spot) { return spot.toLowerCase() === name.toLowerCase(); })) {
    showMessage($("#admin-flying-spots-message"), "That flying spot is already in the list.", false);
    input.focus();
    return;
  }
  adminFlyingSpots.push(name);
  input.value = "";
  renderAdminFlyingSpots(adminFlyingSpots);
  showMessage($("#admin-flying-spots-message"), "Spot added to the list. Save to apply it to the group.", true);
});

$("#admin-flying-spot-input").addEventListener("keydown", function (event) {
  if (event.key === "Enter") {
    event.preventDefault();
    $("#admin-add-flying-spot-button").click();
  }
});

$("#admin-flying-spots-list").addEventListener("click", function (event) {
  const button = event.target.closest("[data-remove-flying-spot]");
  if (!button) return;
  const index = Number(button.getAttribute("data-remove-flying-spot"));
  if (!Number.isInteger(index) || index < 0 || index >= adminFlyingSpots.length) return;
  adminFlyingSpots.splice(index, 1);
  renderAdminFlyingSpots(adminFlyingSpots);
  showMessage($("#admin-flying-spots-message"), "Spot removed from the list. Save to apply the change.", false);
});

$("#admin-save-flying-spots-button").addEventListener("click", async function () {
  const button = $("#admin-save-flying-spots-button");
  setBusy(button, true, "Saving…");
  showMessage($("#admin-flying-spots-message"), "", false);
  try {
    const result = await api("/api/admin/flying-spots", {
      method: "POST",
      body: { spots: adminFlyingSpots.slice() }
    });
    renderAdminFlyingSpots(result.spots || []);
    showMessage($("#admin-flying-spots-message"), "Flying spots saved for this group.", true);
    toast("Group flying spots updated.");
  } catch (error) {
    showMessage($("#admin-flying-spots-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#admin-start-challenge-button").addEventListener("click", async function () {
  const startDate = $("#admin-challenge-start-date").value;
  if (!startDate) {
    showMessage($("#admin-challenge-message"), "Choose a start date first.", false);
    return;
  }
  const label = $("#admin-challenge-status").textContent === "Ended" ? "restart" : "start";
  if (!window.confirm("Are you sure you want to " + label + " the 52-week challenge?")) return;
  const button = $("#admin-start-challenge-button");
  setBusy(button, true, "Saving…");
  showMessage($("#admin-challenge-message"), "", false);
  try {
    await api("/api/admin/challenge/start", { method: "POST", body: { startDate: startDate } });
    showMessage($("#admin-challenge-message"), "The 52-week challenge has been scheduled.", true);
    await loadAdminPanel();
    toast("Challenge window updated.");
  } catch (error) {
    showMessage($("#admin-challenge-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#admin-end-challenge-button").addEventListener("click", async function () {
  if (!window.confirm("End the 52-week challenge now? The group can still use the flight journal.")) return;
  const button = $("#admin-end-challenge-button");
  setBusy(button, true, "Ending…");
  showMessage($("#admin-challenge-message"), "", false);
  try {
    await api("/api/admin/challenge/end", { method: "POST", body: {} });
    showMessage($("#admin-challenge-message"), "The 52-week challenge has ended.", true);
    await loadAdminPanel();
    toast("Challenge ended.");
  } catch (error) {
    showMessage($("#admin-challenge-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#challenge-monthly-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-month-completion]");
  if (!button || button.disabled) return;
  const monthNumber = Number(button.getAttribute("data-month-completion"));
  const completed = button.getAttribute("data-next-completed") === "true";
  setBusy(button, true, "Saving…");
  try {
    const result = await api("/api/challenge/monthly/" + monthNumber + "/completion", {
      method: "POST",
      body: { completed: completed }
    });
    if (challengeData) challengeData.monthlyChallenges = result.monthlyChallenges || [];
    renderMonthlyChallenges(result.monthlyChallenges || []);
    toast(completed ? "Monthly challenge marked complete." : "Completion removed.");
  } catch (error) {
    toast(error.message || "The monthly challenge could not be updated.");
  } finally {
    setBusy(button, false);
  }
});

$("#admin-monthly-challenge-month").addEventListener("change", fillAdminMonthlyChallengeForm);

$("#admin-monthly-challenge-list").addEventListener("click", function (event) {
  const button = event.target.closest("[data-edit-monthly-challenge]");
  if (!button) return;
  $("#admin-monthly-challenge-month").value = button.getAttribute("data-edit-monthly-challenge");
  fillAdminMonthlyChallengeForm();
  $("#admin-monthly-challenge-title").focus();
});

$("#admin-monthly-challenge-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const monthNumber = Number($("#admin-monthly-challenge-month").value);
  const title = $("#admin-monthly-challenge-title").value.trim();
  const description = $("#admin-monthly-challenge-description").value.trim();
  if (title.length < 3 || title.length > 80) {
    showMessage($("#admin-monthly-challenge-message"), "Challenge names must be 3–80 characters.", false);
    return;
  }
  const button = $("#admin-monthly-challenge-save");
  setBusy(button, true, "Saving…");
  showMessage($("#admin-monthly-challenge-message"), "", false);
  try {
    const result = await api("/api/admin/challenge/monthly/" + monthNumber, {
      method: "POST",
      body: { title: title, description: description }
    });
    renderAdminMonthlyChallenges(result.monthlyChallenges || []);
    await loadChallengeData();
    showMessage($("#admin-monthly-challenge-message"), "Month " + monthNumber + " saved.", true);
    toast("Monthly challenge updated.");
  } catch (error) {
    showMessage($("#admin-monthly-challenge-message"), error.message || "The monthly challenge could not be saved.", false);
  } finally {
    setBusy(button, false);
    fillAdminMonthlyChallengeForm();
  }
});
$("#admin-posts-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-admin-delete-post]");
  if (!button) return;
  const postId = button.getAttribute("data-admin-delete-post");
  if (!window.confirm("Delete this post and its stored photo? This cannot be undone.")) return;
  setBusy(button, true, "Deleting…");
  try {
    await api("/api/admin/posts/" + encodeURIComponent(postId), { method: "DELETE" });
    feedState.posts = feedState.posts.filter(function (post) { return post.id !== postId; });
    renderFeed();
    if (!$("#my-logs-view").hidden) await loadMyLogs();
    await loadAdminPanel();
    toast("Post deleted.");
  } catch (error) {
    showMessage($("#admin-message"), error.message, false);
    button.disabled = false;
    button.textContent = "Delete";
  }
});

$("#admin-users-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-admin-user-action]");
  if (!button) return;
  const userId = button.getAttribute("data-admin-user-id");
  const username = button.getAttribute("data-admin-user-name");
  if (!window.confirm("Remove " + username + " from this group? Their account and personal Hangar remain, but they cannot rejoin with this invite code.")) return;
  setBusy(button, true, "Removing…");
  try {
    await api("/api/admin/users/" + encodeURIComponent(userId) + "/kick", { method: "POST" });
    await loadAdminPanel();
    await loadGroupPanel();
    toast(username + " was removed from the group.");
  } catch (error) {
    showMessage($("#admin-message"), error.message, false);
    button.disabled = false;
    button.textContent = "Kick";
  }
});



$("#group-setup-signout").addEventListener("click", async function () {
  try { await api("/api/auth/logout", { method: "POST", body: {} }); } catch (_error) {}
  showSignedOut();
});

$("#group-create-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  await createOrJoinGroup("/api/groups/create", {
    name: $("#group-create-name").value.trim(),
    maxMembers: Number($("#group-create-limit").value)
  }, $("#group-create-button"), $("#group-create-message"));
});
$("#group-join-code").addEventListener("input", function () {
  const clean = this.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  this.value = clean.length > 4 ? clean.slice(0, 4) + "-" + clean.slice(4) : clean;
});
$("#group-join-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  await createOrJoinGroup("/api/groups/join", {
    code: $("#group-join-code").value.trim().toUpperCase()
  }, $("#group-join-button"), $("#group-join-message"));
  $("#group-join-code").value = "";
});

$("#group-tab").addEventListener("click", function () { switchView("group"); });
$("#group-settings-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const button = $("#group-settings-save");
  setBusy(button, true, "Saving…");
  showMessage($("#group-settings-message"), "", false);
  try {
    await api("/api/group/settings", {
      method: "POST",
      body: {
        name: $("#group-settings-name").value.trim(),
        maxMembers: Number($("#group-settings-limit").value)
      }
    });
    await loadGroupPanel();
    toast("Group settings saved.");
  } catch (error) {
    showMessage($("#group-settings-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});
$("#group-copy-code").addEventListener("click", async function () {
  try {
    await navigator.clipboard.writeText($("#group-invite-code").textContent);
    toast("Invite code copied.");
  } catch (_error) {
    showMessage($("#group-message"), "Copy isn't available here. You can select the invite code and copy it manually.", false);
  }
});
$("#group-regenerate-code").addEventListener("click", async function () {
  if (!window.confirm("Generate a new invite code? The old code will stop working.")) return;
  setBusy($("#group-regenerate-code"), true, "Generating…");
  try {
    await api("/api/group/invite-code", { method: "POST", body: {} });
    await loadGroupPanel();
    toast("New invite code generated.");
  } catch (error) {
    showMessage($("#group-message"), error.message, false);
  } finally {
    setBusy($("#group-regenerate-code"), false);
  }
});
$("#group-members-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-group-view-hangar], [data-group-role], [data-group-transfer-owner], [data-group-kick]");
  if (!button || !currentGroup) return;
  if (button.hasAttribute("data-group-view-hangar")) {
    openHangar(button.getAttribute("data-group-view-hangar"), button.getAttribute("data-group-view-hangar-name"));
    return;
  }
  const userId = button.getAttribute("data-group-user-id") ||
      button.getAttribute("data-group-transfer-owner") || button.getAttribute("data-group-kick");
  const username = button.getAttribute("data-group-user-name") || "this participant";

  if (button.hasAttribute("data-group-role")) {
    const role = button.getAttribute("data-group-role");
    const message = role === "admin"
      ? "Give " + username + " administrator access to this group?"
      : "Remove administrator access from " + username + "?";
    if (!window.confirm(message)) return;
    setBusy(button, true, "Saving…");
    try {
      await api("/api/group/members/" + encodeURIComponent(userId) + "/role", {
        method: "POST", body: { role: role }
      });
      await loadGroupPanel();
      toast(role === "admin" ? username + " is now an administrator." : username + " is now a member.");
    } catch (error) {
      showMessage($("#group-message"), error.message, false);
      button.disabled = false;
    }
    return;
  }

  if (button.hasAttribute("data-group-transfer-owner")) {
    if (!window.confirm("Transfer group ownership to " + username + "? You will become an administrator, and they will become the owner.")) return;
    setBusy(button, true, "Transferring…");
    try {
      await api("/api/group/transfer", { method: "POST", body: { userId: userId } });
      await checkSession();
      switchView("group");
      toast("Group ownership transferred.");
    } catch (error) {
      showMessage($("#group-message"), error.message, false);
      button.disabled = false;
    }
    return;
  }

  if (button.hasAttribute("data-group-kick")) {
    if (!window.confirm("Remove " + username + " from this group? Their account and personal Hangar remain, but they cannot rejoin with this group's invite code.")) return;
    setBusy(button, true, "Removing…");
    try {
      await api("/api/group/members/" + encodeURIComponent(userId) + "/kick", { method: "POST", body: {} });
      await loadGroupPanel();
      await loadAdminPanelIfOpen();
      toast(username + " was removed from the group.");
    } catch (error) {
      showMessage($("#group-message"), error.message, false);
      button.disabled = false;
    }
  }
});
async function loadAdminPanelIfOpen() {
  if (!$("#admin-view").hidden) await loadAdminPanel();
}
$("#group-bans-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-group-unban]");
  if (!button) return;
  const userId = button.getAttribute("data-group-unban");
  const username = button.getAttribute("data-group-user-name");
  if (!window.confirm("Remove the group restriction for " + username + "? They will need the current invite code to rejoin.")) return;
  setBusy(button, true, "Restoring…");
  try {
    await api("/api/group/bans/" + encodeURIComponent(userId) + "/restore", { method: "POST", body: {} });
    await loadGroupPanel();
    toast(username + " can join again with the current code.");
  } catch (error) {
    showMessage($("#group-message"), error.message, false);
    button.disabled = false;
  }
});
$("#group-leave-button").addEventListener("click", async function () {
  if (!window.confirm("Leave " + (currentGroup ? currentGroup.name : "this group") + "? Your flight posts and Hangar entries will remain with the group, but you will no longer be able to see them.")) return;
  setBusy($("#group-leave-button"), true, "Leaving…");
  try {
    await api("/api/group/leave", { method: "POST", body: {} });
    await checkSession();
    toast("You left the group.");
  } catch (error) {
    showMessage($("#group-message"), error.message, false);
    setBusy($("#group-leave-button"), false);
  }
});

$("#hangar-tab").addEventListener("click", function () {
  openHangar(currentUser.id, currentUser.username);
});
$("#settings-tab").addEventListener("click", function () { switchView("settings"); });
$("#hangar-back-button").addEventListener("click", function () { switchView("group"); });
$("#hangar-add-button").addEventListener("click", function () {
  $("#hangar-add-button").hidden = true;
  $("#hangar-add-panel").hidden = false;
  $("#hangar-plane-name").focus();
});
$("#hangar-cancel-add-button").addEventListener("click", function () {
  $("#hangar-add-panel").hidden = true;
  $("#hangar-add-button").hidden = !activeHangarIsMine;
});

$("#hangar-photo").addEventListener("change", function () {
  handleHangarPhotoSelection(this.files && this.files[0]);
});
$("#hangar-remove-photo-button").addEventListener("click", function () {
  resetHangarPhoto();
  showMessage($("#hangar-photo-message"), "Photo removed.", false);
});
$("#hangar-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $("#hangar-save-button");
  const name = $("#hangar-plane-name").value.trim();
  setBusy(button, true, "Adding…");
  showMessage($("#hangar-form-message"), "", false);
  try {
    await api("/api/hangar", {
      method: "POST",
      body: {
        name: name,
        description: $("#hangar-plane-description").value.trim(),
        photoBase64: selectedHangarPhotoBase64
      }
    });
    form.reset();
    resetHangarPhoto();
    showMessage($("#hangar-form-message"), "Aircraft added to your Hangar.", true);
    await loadHangar();
    toast("Aircraft added to your Hangar.");
  } catch (error) {
    showMessage($("#hangar-form-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});
$("#hangar-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-delete-hangar-plane]");
  if (!button || !activeHangarIsMine) return;
  const id = button.getAttribute("data-delete-hangar-plane");
  const name = button.getAttribute("data-delete-hangar-name");
  if (!window.confirm("Remove " + name + " from your Hangar?")) return;
  setBusy(button, true, "Removing…");
  try {
    await api("/api/hangar/" + encodeURIComponent(id), { method: "DELETE" });
    await loadHangar();
    toast("Aircraft removed from your Hangar.");
  } catch (error) {
    showMessage($("#hangar-message"), error.message, false);
    button.disabled = false;
    button.textContent = "Remove from Hangar";
  }
});

$("#settings-avatar-file").addEventListener("change", function () {
  handleAvatarPhotoSelection(this.files && this.files[0]);
});
$("#settings-avatar-remove").addEventListener("click", function () {
  selectedAvatarBase64 = "";
  $("#settings-avatar-file").value = "";
  updateSettingsAvatarPreview();
  showMessage($("#settings-avatar-message"), "Profile picture will be removed when you save.", false);
});
$("#settings-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const button = $("#settings-save-button");
  setBusy(button, true, "Saving…");
  showMessage($("#settings-message"), "", false);
  try {
    const result = await api("/api/settings", {
      method: "POST",
      body: {
        username: $("#settings-username").value.trim(),
        avatarBase64: selectedAvatarBase64
      }
    });
    currentUser = result.user;
    currentUser.avatarBase64 = result.avatarBase64 || "";
    showSignedIn(currentUser);
    $("#settings-username").value = currentUser.username;
    selectedAvatarBase64 = currentUser.avatarBase64;
    updateSettingsAvatarPreview();
    showMessage($("#settings-message"), "Your profile has been updated.", true);
    if (!currentUser.isAdmin && !$("#admin-view").hidden) switchView("feed");
    toast("Settings saved.");
  } catch (error) {
    showMessage($("#settings-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#feed-tab").addEventListener("click", function () { switchView("feed"); });
$("#my-logs-tab").addEventListener("click", function () { switchView("mine"); });
$("#log-flight-button").addEventListener("click", function () { switchView("log"); });
$("#log-flight-button-secondary").addEventListener("click", function () { switchView("log"); });
$("#back-to-feed-button").addEventListener("click", function () { switchView("feed"); });

$("#flying-spot").addEventListener("change", function () {
  const isOther = this.value === "other";
  $("#other-spot-field").hidden = !isOther;
  $("#other-spot").required = isOther;
  if (!isOther) $("#other-spot").value = "";
});

$("#flight-plane-options").addEventListener("change", function (event) {
  const checkbox = event.target.closest("[data-flight-plane]");
  if (!checkbox) return;
  const planeName = checkbox.getAttribute("data-flight-plane") || "";
  const selectedIndex = selectedPlanes.findIndex(function (name) { return name.toLowerCase() === planeName.toLowerCase(); });
  if (checkbox.checked) {
    if (selectedIndex === -1 && selectedPlanes.length >= 8) {
      checkbox.checked = false;
      showMessage($("#post-message"), "You can select up to eight aircraft for one flight log.", false);
      return;
    }
    if (selectedIndex === -1) selectedPlanes.push(planeName);
  } else if (selectedIndex !== -1) selectedPlanes.splice(selectedIndex, 1);
  const card = checkbox.closest(".flight-plane-option");
  if (card) card.classList.toggle("selected", checkbox.checked);
  renderSelectedPlanes();
  showMessage($("#post-message"), "", false);
});

$("#flight-plane-options").addEventListener("click", function (event) {
  if (event.target.closest("[data-retry-flight-hangar]")) {
    loadFlightPlaneOptions();
    return;
  }
  if (!event.target.closest("#open-hangar-from-log")) return;
  activeHangarUserId = currentUser.id;
  activeHangarUsername = currentUser.username;
  switchView("hangar");
});

$("#post-photo").addEventListener("change", function () {
  handlePhotoSelection(this.files && this.files[0]);
});
$("#remove-photo-button").addEventListener("click", function () {
  clearPhoto();
  showMessage($("#photo-message"), "Photo removed. Choose another photo to continue.", false);
});

$("#post-flight-date").addEventListener("change", renderCoverForOptions);

$("#challenge-request-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const button = $("#challenge-request-send");
  showMessage($("#challenge-request-message"), "", false);
  const targetUserId = $("#challenge-request-target").value;
  const weekNumber = Number($("#challenge-request-week").value);
  if (!targetUserId || !Number.isInteger(weekNumber)) {
    showMessage($("#challenge-request-message"), "Choose a participant and week first.", false);
    return;
  }
  setBusy(button, true, "Sending…");
  try {
    await api("/api/challenge/requests", {
      method: "POST",
      body: { targetUserId: targetUserId, weekNumber: weekNumber }
    });
    showMessage($("#challenge-request-message"), "Your request was sent.", true);
    await loadChallengeData();
    toast("Cover request sent.");
  } catch (error) {
    showMessage($("#challenge-request-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#challenge-incoming-list").addEventListener("click", async function (event) {
  const logButton = event.target.closest("[data-log-for-request]");
  if (logButton) {
    pendingCoverRequest = {
      requestId: logButton.getAttribute("data-log-for-request"),
      userId: logButton.getAttribute("data-requester-id"),
      username: logButton.getAttribute("data-requester-name"),
      weekIndex: Number(logButton.getAttribute("data-request-week"))
    };
    switchView("log");
    renderCoverForOptions();
    return;
  }
  const declineButton = event.target.closest("[data-decline-cover-request]");
  if (!declineButton) return;
  const requestId = declineButton.getAttribute("data-decline-cover-request");
  setBusy(declineButton, true, "Declining…");
  try {
    await api("/api/challenge/requests/" + encodeURIComponent(requestId) + "/decline", {
      method: "POST", body: {}
    });
    await loadChallengeData();
    toast("Request declined.");
  } catch (error) {
    toast(error.message);
    declineButton.disabled = false;
  }
});

$("#challenge-outgoing-list").addEventListener("click", async function (event) {
  const button = event.target.closest("[data-cancel-cover-request]");
  if (!button) return;
  const requestId = button.getAttribute("data-cancel-cover-request");
  setBusy(button, true, "Cancelling…");
  try {
    await api("/api/challenge/requests/" + encodeURIComponent(requestId) + "/cancel", {
      method: "POST", body: {}
    });
    await loadChallengeData();
    toast("Request cancelled.");
  } catch (error) {
    toast(error.message);
    button.disabled = false;
  }
});

$("#post-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  // currentTarget is only reliable during the synchronous event dispatch.
  // Keep the form reference for use after the asynchronous API request.
  const form = event.currentTarget;
  const button = $("#publish-post-button");
  showMessage($("#post-message"), "", false);

  if (!selectedPlanes.length) {
    showMessage($("#post-message"), "Please select at least one aircraft from your Hangar.", false);
    $("#flight-plane-options").focus();
    return;
  }
  setBusy(button, true, "Publishing...");
  try {
    const published = await api("/api/posts", {
      method: "POST",
      body: {
        flightDate: $("#post-flight-date").value,
        spot: $("#flying-spot").value,
        otherSpot: $("#other-spot").value.trim(),
        planes: selectedPlanes.slice(),
        coverForUserId: $("#cover-for-participant").value || "",
        description: $("#post-description").value.trim(),
        photoMime: selectedPhotoBase64 ? "image/jpeg" : "",
        photoBase64: selectedPhotoBase64
      }
    });
    const weeklyCredit = published.challengeCredit;
    pendingCoverRequest = null;
    $("#cover-request-context").hidden = true;
    const successMessage = weeklyCredit && weeklyCredit.coveredUserCredited
      ? (weeklyCredit.youCredited
          ? "Your flight counted for you and " + weeklyCredit.coveredUsername + " (week " + weeklyCredit.weekNumber + ")."
          : "Your flight counted for " + weeklyCredit.coveredUsername + " (week " + weeklyCredit.weekNumber + "). Your own weekly credit was already complete.")
      : (weeklyCredit && !weeklyCredit.youCredited
          ? "Flight logged. Your weekly credit was already complete."
          : "Your flight log has been posted.");

    form.reset();
    selectedPlanes = [];
    renderSelectedPlanes();
    clearPhoto();
    $("#other-spot-field").hidden = true;
    $("#other-spot").required = false;
    $("#post-flight-date").value = localDate();
    await refreshMyStats();
    feedState = { posts: [], hasMore: false, nextCursor: null, loading: false };
    switchView("feed");
    toast(successMessage);
  } catch (error) {
    showMessage($("#post-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#create-fun-post-button").addEventListener("click", function () { switchView("fun-post"); });
$("#back-to-feed-fun-button").addEventListener("click", function () { switchView("feed"); });
$("#fun-post-photo").addEventListener("change", function () {
  handleFunPhotoSelection(this.files && this.files[0]);
});
$("#fun-post-photo-remove-button").addEventListener("click", function () {
  clearFunPhoto();
  showMessage($("#fun-post-photo-message"), "Photo removed.", false);
});
$("#fun-post-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $("#publish-fun-post-button");
  const description = $("#fun-post-text").value.trim();
  showMessage($("#fun-post-message"), "", false);
  if (!description && !selectedFunPhotoBase64) {
    showMessage($("#fun-post-message"), "Add some text, a photo, or both before posting.", false);
    return;
  }

  setBusy(button, true, "Posting…");
  try {
    await api("/api/posts", {
      method: "POST",
      body: {
        postType: "fun",
        description: description,
        photoMime: selectedFunPhotoBase64 ? "image/jpeg" : "",
        photoBase64: selectedFunPhotoBase64
      }
    });
    form.reset();
    clearFunPhoto();
    feedState = { posts: [], hasMore: false, nextCursor: null, loading: false };
    switchView("feed");
    toast("Your fun post has been shared.");
  } catch (error) {
    showMessage($("#fun-post-message"), error.message, false);
  } finally {
    setBusy(button, false);
  }
});

$("#load-older-button").addEventListener("click", function () { loadFeed(true); });
$("#feed-scroller").addEventListener("scroll", function () {
  if (this.scrollTop < 100 && feedState.hasMore && !feedState.loading) {
    loadFeed(true);
  }
  if (this.scrollHeight - this.clientHeight - this.scrollTop < 80) {
    $("#new-posts-bar").hidden = true;
  }
});
$("#new-posts-button").addEventListener("click", function () {
  $("#feed-scroller").scrollTop = $("#feed-scroller").scrollHeight;
  $("#new-posts-bar").hidden = true;
});

initializeTheme();
$("#post-flight-date").value = localDate();
checkSession();
