// Shared by Apps Script preview and the Node worker. Keep its bot copy identical.
const QUARTER_COMMITTEE_ROLE_NAMES_ = ["Board Members", "Clinical", "Finance", "Health Education", "Internal Affairs", "Mental Health", "Nutrition", "Social Outreach", "Women's Health"];

function normalizeQuarterDiscordRoleName_(name) {
  return String(name || "").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
}

function buildQuarterDiscordPlan_(snapshot, options) {
  const input = options || {};
  const roles = snapshot.roles || [];
  const guild = snapshot.guild || {};
  const botRoles = snapshot.botMember?.roles || [];
  const permissions = roles.filter(role => role.id === guild.id || botRoles.includes(role.id))
    .reduce((bits, role) => bits | BigInt(role.permissions || "0"), BigInt(0));
  const canManage = (permissions & BigInt(8)) !== BigInt(0) || (permissions & BigInt(268435456)) !== BigInt(0);
  const highest = Math.max(0, ...roles.filter(role => botRoles.includes(role.id)).map(role => Number(role.position)));
  const manageable = role => canManage && role.id !== guild.id && !role.managed && Number(role.position) < highest;
  const roleNames = new Set(QUARTER_COMMITTEE_ROLE_NAMES_.map(normalizeQuarterDiscordRoleName_));
  const committeeRoles = roles.filter(role => roleNames.has(normalizeQuarterDiscordRoleName_(role.name)));
  const newRoles = roles.filter(role => normalizeQuarterDiscordRoleName_(role.name) === "new member");
  const findRole = name => {
    const matches = roles.filter(role => normalizeQuarterDiscordRoleName_(role.name) === name);
    return matches.length === 1 ? matches[0] : null;
  };
  const active = findRole("active member"), inactive = findRole("inactive member"), flag = findRole("status flag");
  const errors = new Set(), warnings = new Set();
  if (!canManage) errors.add("The bot needs Manage Roles permission.");
  if (!committeeRoles.some(role => normalizeQuarterDiscordRoleName_(role.name) === "board members")) errors.add("The Board Members role is missing; board protection cannot be verified.");
  if (!newRoles.length) warnings.add('No "New member" role was found; there is no new-member role to remove.');
  const boardIds = new Set(input.boardDiscordIds || []);
  const flagByDiscordId = {};
  const actions = [];
  const counts = { committeeMembers: 0, newMemberMembers: 0, boardProtected: 0, inactiveMembers: 0, activeMembers: 0, roleRemovals: 0 };
  (snapshot.members || []).forEach(member => {
    if (member.user?.bot) return;
    const id = String(member.user?.id || "");
    const held = roles.filter(role => (member.roles || []).includes(role.id));
    const board = boardIds.has(id) || held.some(role => normalizeQuarterDiscordRoleName_(role.name) === "board members");
    if (board) { boardIds.add(id); counts.boardProtected++; }
    flagByDiscordId[id] = Boolean(flag && member.roles.includes(flag.id));
    const desired = input.portalStatesByDiscordId?.[id];
    const state = String(desired?.status || "").trim().toLowerCase();
    const alumni = held.some(role => normalizeQuarterDiscordRoleName_(role.name) === "alumni <3");
    const remove = new Set(), add = new Set();
    const heldCommittees = committeeRoles.filter(role => member.roles.includes(role.id));
    const heldNew = newRoles.filter(role => member.roles.includes(role.id));
    if (!board && heldCommittees.length) { counts.committeeMembers++; heldCommittees.forEach(role => remove.add(role.id)); }
    if (heldNew.length) { counts.newMemberMembers++; heldNew.forEach(role => remove.add(role.id)); }
    if (desired) {
      if (!active || !inactive || !manageable(active) || !manageable(inactive)) errors.add("Exactly one manageable Active Member role and Inactive Member role are required.");
      if (alumni) {
        if (inactive && member.roles.includes(inactive.id)) remove.add(inactive.id);
      } else if (state === "inactive") {
        counts.inactiveMembers++;
        const saved = String(desired.flagSnapshot || "").trim().toLowerCase();
        const keepFlag = saved ? saved === "yes" : flagByDiscordId[id];
        held.forEach(role => {
          if (role.id === inactive?.id || (keepFlag && role.id === flag?.id) || (board && committeeRoles.some(item => item.id === role.id))) return;
          if (manageable(role)) remove.add(role.id);
        });
        if (inactive && !member.roles.includes(inactive.id)) add.add(inactive.id);
        if (active && member.roles.includes(active.id)) remove.add(active.id);
      } else if (state === "active" || state === "probation") {
        counts.activeMembers++;
        if (active && !board && !member.roles.includes(active.id)) add.add(active.id);
        if (inactive && member.roles.includes(inactive.id)) remove.add(inactive.id);
        const keepFlag = state === "probation" || String(desired.flagSnapshot || "").toLowerCase() === "yes";
        if (keepFlag && (!flag || !manageable(flag))) errors.add("A manageable Status Flag role is required to preserve probation/restoration flags.");
        if (keepFlag && flag && !member.roles.includes(flag.id)) add.add(flag.id);
        if (!keepFlag && flag && member.roles.includes(flag.id)) remove.add(flag.id);
      }
    }
    [...remove, ...add].forEach(roleId => {
      const role = roles.find(item => item.id === roleId);
      if (!role || !manageable(role)) errors.add('The bot cannot manage "' + (role?.name || roleId) + '". Check its role position and Manage Roles permission.');
    });
    if (!remove.size && !add.size) return;
    if (id === guild.owner_id) errors.add("The server owner has roles that need changing. Review those roles manually before the transition.");
    counts.roleRemovals += remove.size;
    actions.push({ discordId: id, uid: String(desired?.uid || ""), name: member.nick || member.user.global_name || member.user.username || id,
      isBoard: board, desiredStatus: state, flagSnapshot: String(desired?.flagSnapshot || ""),
      before: member.roles.slice().sort(), remove: [...remove].sort(), add: [...add].sort(),
      removeNames: [...remove].map(roleId => roles.find(role => role.id === roleId)?.name || roleId),
      addNames: [...add].map(roleId => roles.find(role => role.id === roleId)?.name || roleId) });
  });
  return { guildId: guild.id, server: guild.name, actions, counts: { ...counts, affectedMembers: actions.length },
    boardDiscordIds: [...boardIds].sort(), flagByDiscordId, errors: [...errors], warnings: [...warnings],
    roleSignature: JSON.stringify(roles.map(role => [role.id, role.name, role.position, role.managed, role.permissions]).sort()) };
}

if (typeof module !== "undefined" && module.exports) module.exports = { QUARTER_COMMITTEE_ROLE_NAMES_, normalizeQuarterDiscordRoleName_, buildQuarterDiscordPlan_ };
