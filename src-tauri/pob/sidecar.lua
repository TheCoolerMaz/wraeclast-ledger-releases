-- Build-aware trade scoring: Path of Building (PoE2) headless as a sidecar process.
-- Run by the app as: luajit run.lua sidecar.lua   (cwd = PoB's src/, see src-tauri/src/pob.rs)
-- or by hand:        scripts/pob-headless/pob.sh src-tauri/pob/sidecar.lua --selftest TESTDATA_DIR
--
-- Protocol: one JSON request per stdin line; one response per request on stdout, as a line
-- starting with "\30WL " followed by JSON. Anything else PoB prints is noise (also on stdout
-- before this file runs), so the reader skips lines without the prefix. Requests:
--   {"cmd":"ping"}                         → {"ok":true}
--   {"cmd":"load","code":"<code or XML>"}  → {"ok":true,"build":{…summary…}} | {"ok":false,"error":…}
--   {"cmd":"score","items":[{"id":…,"item":{…trade fetch item JSON…}} or {"id":…,"text":"…game item text…"}]}
--                                          → {"ok":true,"results":[{"id","text","slots":[…]}|{"id","error"}]}
--   {"cmd":"tree", part?}                  → {"ok":true,"tree":{…}} the loaded build's passive tree for drawing
--                                             (a default build if none is loaded; tree.lua); part
--                                             "static" / "build": the tree version's part / the build's
--   {"cmd":"skills"}                       → {"ok":true,"skills":{main, dps_stat, list:[{index,label,dps,…}]}}
--                                             PoB's DPS per skill group as the main skill (tree.lua)
--   {"cmd":"optimise", …}                  → {"ok":true,"result":{…}} (tree.lua). While it runs, progress
--                                             lines "\30WP {…}" come first; a {"cmd":"stop"} line sent
--                                             meanwhile stops it with the best tree so far.
--   {"cmd":"set_level","level":N,"regem":bool} / {"cmd":"equip","slot":S,"text"|"trade":…} /
--   {"cmd":"unequip","slot":S} / {"cmd":"template","archetype":…,"class","ascendancy","level","mods"}
--                                          → {"ok":true,"code":…,"build":{…summary…},…} the new build,
--                                             loaded (plans.lua); {"cmd":"archetypes"} → the templates
--   {"cmd":"import_character","character":{…},"code"?:…}
--                                          → {"ok":true,"code":…,"build":{…summary…}} a character from GGG's
--                                             character API through PoB's importer (into `code` if given)
--   {"cmd":"find_best","slot":S,"weights":[…],…}
--                                          → {"ok":true,"find":{…}} trade-stat weights for a slot's
--                                             weighted-sum search (findbest.lua)
--   {"cmd":"quit"}
-- Item conversion follows PoB's own TradeQueryRequests:FetchResultBlock (MIT, see THIRD_PARTY.md);
-- scoring follows its Trader / item tooltip: CalcsTab:GetMiscCalculator() with
-- {repSlotName, repItem} per slot the item fits.

local json = require("dkjson")
-- GC pause 150: a collection starts when the heap is 1.5× what the last one left (Lua's default 200
-- = 2×). On a Witchhunter's My tree run at 115 points peak RSS 695 → 371 MB for
-- 2.99 → 3.46 ms per evaluation; its Next points run 667 → 477 MB, same result. WL_GC_PAUSE overrides it
collectgarbage("setpause", tonumber(os.getenv("WL_GC_PAUSE")) or 150)

-- PoB's copyTableSafe (Modules/Common.lua) sets the copy's metatable before filling it. A class's
-- parent proxy is its own metatable with __newindex = the object it belongs to, so copying one writes
-- every field into the ORIGINAL object: the shared tree's attribute option nodes' modLists then point
-- at the copy, and the next copy (PassiveSpec:SwitchAttributeNode, on every build load) copies that
-- copy too. Depending on table iteration order, about one selftest in 3 grows a chain one level per
-- load, ~5 GB of RSS by the end (the tree's nodes reaching 7.9 M tables instead of 107 k).
-- Same copy, filled with rawset and the metatable set last; every PoB module calls the global.
do
	local subTableMap = { }
	local function copy(tbl, noRecurse, preserveMeta, isSubTable)
		if not noRecurse and not isSubTable then wipeTable(subTableMap) end
		local out = { }
		if not noRecurse then subTableMap[tbl] = out end
		for k, v in pairs(tbl) do
			if not noRecurse and type(v) == "table" then
				rawset(out, k, subTableMap[v] or copy(v, false, preserveMeta, true))
			else
				rawset(out, k, v)
			end
		end
		if preserveMeta then setmetatable(out, getmetatable(tbl)) end
		if not noRecurse and not isSubTable then wipeTable(subTableMap) end
		return out
	end
	copyTableSafe = copy
end
local out = io.stdout
local OBJ = { __jsontype = "object" }
local function obj(t) return setmetatable(t or { }, OBJ) end

-- PoB's own prints go to stderr from here on, so stdout carries only responses.
print = function(...)
	local parts = { }
	for i = 1, select("#", ...) do parts[#parts + 1] = tostring((select(i, ...))) end
	io.stderr:write(table.concat(parts, "\t"), "\n")
end
function ConPrintf(fmt, ...) io.stderr:write(string.format(fmt, ...), "\n") end

local function send(t)
	out:write("\30WL ", json.encode(t), "\n")
	out:flush()
end

local function sendProgress(t)
	out:write("\30WP ", json.encode(t), "\n")
	out:flush()
end

-- Files next to this one (written there together by the app).
local here = (debug.getinfo(1, "S").source:match("^@(.*)[/\\]") or ".")

-- Finite numbers only (JSON has no inf/nan).
local function num(v)
	if type(v) ~= "number" or v ~= v or v == math.huge or v == -math.huge then return nil end
	return v
end

---------------------------------------------------------------------------------------------
-- Stats offered for sorting: PoB's power stat list (Modules/Data.lua) minus the non-item ones,
-- plus resistances (not in that list; the item tooltip shows them).
local STATS = { }
do
	local seen = { }
	for _, s in ipairs(data.powerStatList) do
		if s.stat and not s.ignoreForItems and not seen[s.stat] then
			seen[s.stat] = true
			-- "Taken X dmg" are better when lower (PoB negates them with `transform`).
			STATS[#STATS + 1] = { stat = s.stat, label = s.label, lower_better = s.transform ~= nil }
		end
	end
	for _, r in ipairs({ { "FireResist", "Fire Resistance" }, { "ColdResist", "Cold Resistance" },
		{ "LightningResist", "Lightning Resistance" }, { "ChaosResist", "Chaos Resistance" } }) do
		if not seen[r[1]] then STATS[#STATS + 1] = { stat = r[1], label = r[2] } end
	end
end

local function pick(output)
	local t = obj()
	for _, s in ipairs(STATS) do t[s.stat] = num(output[s.stat]) end
	return t
end

---------------------------------------------------------------------------------------------
-- Trade fetch item JSON → PoB item text. Port of the converter inlined in PoB's
-- Classes/TradeQueryRequests.lua (FetchResultBlock), with two additions: mods may be plain
-- strings (older responses), and separate fractured/desecrated/crafted/mutated arrays (EE's
-- older shape) become explicit lines with PoB's {flag} prefixes, as the flags do in the
-- current shape.
function tradeItemToText(item)
	local function first(property)
		local v = property.values and property.values[1]
		return v and v[1]
	end
	local spirit, armour, evasion, es, charmSlots, quality, radius, limit
	for _, property in ipairs(item.properties or { }) do
		local name = escapeGGGString(property.name or "")
		if name == "Armour" then armour = first(property)
		elseif name == "Evasion Rating" then evasion = first(property)
		elseif name == "Energy Shield" then es = first(property)
		elseif name == "Quality" then quality = first(property) and first(property):match("(%d+)")
		elseif name == "Spirit" then spirit = first(property)
		elseif name == "Charm Slots" then charmSlots = first(property)
		elseif name == "Radius" then radius = first(property)
		elseif name == "Limited to" then limit = first(property)
		end
	end
	local lines = { }
	local function add(s) lines[#lines + 1] = s end
	add("Rarity: " .. (item.rarity or "Normal"))
	-- name is empty on magic items (the full name is the typeLine) and set on rares/uniques.
	if item.name and item.name ~= "" then add(item.name) end
	add(item.typeLine or item.baseType or "")
	if charmSlots then add("Charm Slots: " .. charmSlots) end
	if spirit then add("Spirit: " .. spirit) end
	if armour then add("Armour: " .. armour) end
	if evasion then add("Evasion: " .. evasion) end
	if es then add("Energy Shield: " .. es) end
	if item.ilvl then add("Item Level: " .. item.ilvl) end
	if quality then add("Quality: " .. quality) end
	if type(item.sockets) == "table" and #item.sockets > 0 then
		local s = { }
		for _ in ipairs(item.sockets) do s[#s + 1] = "S" end
		add("Sockets: " .. table.concat(s, " "))
	end
	for _, r in ipairs(item.requirements or { }) do
		if r.name == "Level" then add("LevelReq: " .. first(r)) end
	end
	if radius then add("Radius: " .. radius) end
	if limit then add("Limited to: " .. limit) end

	local function line(m, prefix)
		local s = prefix or ""
		if type(m) == "string" then return s .. escapeGGGString(m) end
		for flag, on in pairs(m.flags or { }) do
			if on then s = s .. "{" .. flag .. "}" end
		end
		return s .. escapeGGGString(m.description or "")
	end
	local enchant, rune, implicit = item.enchantMods or { }, item.runeMods or { }, item.implicitMods or { }
	add("Implicits: " .. (#enchant + #rune + #implicit))
	for _, m in ipairs(enchant) do add(line(m, "{enchant}")) end
	for _, m in ipairs(rune) do add(line(m, "{enchant}{rune}")) end
	for _, m in ipairs(implicit) do add(line(m)) end
	for _, m in ipairs(item.fracturedMods or { }) do add(line(m, "{fractured}")) end
	for _, m in ipairs(item.explicitMods or { }) do add(line(m)) end
	for _, m in ipairs(item.craftedMods or { }) do add(line(m, "{crafted}")) end
	for _, m in ipairs(item.desecratedMods or { }) do add(line(m, "{desecrated}")) end
	for _, m in ipairs(item.mutatedMods or { }) do add(line(m, "{mutated}")) end
	if item.duplicated or item.mirrored then add("Mirrored") end
	if item.doubleCorrupted then add("Twice Corrupted") elseif item.corrupted then add("Corrupted") end
	if item.sanctified then add("Sanctified") end
	return table.concat(lines, "\n")
end

---------------------------------------------------------------------------------------------
local calc, base -- misc calculator and the equipped output, taken after each load

local function refresh()
	runCallback("OnFrame")
	calc, base = build.calcsTab:GetMiscCalculator()
end

-- PoB's CombinedDPS with skill group `i` as the main skill: one misc-calculator run (a fresh
-- environment each call) instead of a whole BuildOutput per group (an auto pick 665-834 -> 209-219 ms,
-- the same DPS). The caller sets build.mainSocketGroup back or to
-- its pick and refreshes.
local function groupDps(i)
	build.mainSocketGroup = i
	wipeGlobalCache() -- as a refresh does
	return num(calc(nil, false).CombinedDPS) or 0
end

local function dpsStat()
	-- FullDPS exists only when a skill is ticked "Include in Full DPS" (Calcs.lua).
	if num(base.FullDPS) and base.FullDPS > 0 then return "FullDPS" end
	return "CombinedDPS"
end

-- PoB disambiguates some bases ("Two-Toned Boots (Armour/Evasion)"); the game's name has no suffix.
local function baseName(item)
	return item.baseName and (item.baseName:gsub(" %(.+%)$", "")) or nil
end

-- The game's "Item Class:" line for a PoB base (the trade parser's ITEM_CLASSES names).
local ITEM_CLASS = {
	["Amulet"] = "Amulets", ["Ring"] = "Rings", ["Belt"] = "Belts", ["Body Armour"] = "Body Armours",
	["Boots"] = "Boots", ["Gloves"] = "Gloves", ["Helmet"] = "Helmets", ["Focus"] = "Foci", ["Quiver"] = "Quivers",
	["Bow"] = "Bows", ["Crossbow"] = "Crossbows", ["Dagger"] = "Daggers", ["Claw"] = "Claws",
	["One Hand Axe"] = "One Hand Axes", ["One Hand Mace"] = "One Hand Maces", ["One Hand Sword"] = "One Hand Swords",
	["Two Hand Axe"] = "Two Hand Axes", ["Two Hand Mace"] = "Two Hand Maces", ["Two Hand Sword"] = "Two Hand Swords",
	["Spear"] = "Spears", ["Flail"] = "Flails", ["Sceptre"] = "Sceptres", ["Wand"] = "Wands", ["Talisman"] = "Talismans",
	["Jewel"] = "Jewels", ["Charm"] = "Charms", ["Fishing Rod"] = "Fishing Rods", ["TrapTool"] = "Traps",
}
local function itemClass(item)
	local base = item.base or { }
	local t = base.type
	if t == "Shield" then return (item.baseName or ""):match("Buckler") and "Bucklers" or "Shields" end
	if t == "Staff" then return base.subType == "Warstaff" and "Quarterstaves" or "Staves" end
	if t == "Flask" then return (base.subType or "Life") .. " Flasks" end
	return ITEM_CLASS[t] or t
end

local SECTION_SUFFIX = { enchant = " (enchant)", rune = " (rune)", implicit = " (implicit)", fractured = " (fractured)",
	desecrated = " (desecrated)", crafted = " (crafted)" }

-- The item as the game's plain Ctrl+C text (what the Trade tab's paste reads): class, rarity, name,
-- properties as PoB computes them (quality, weapon damage, defences), requirements, sockets, item
-- level, then the mod sections with the game's line markers. No "(augmented)" markers or flavour text.
local function itemText(item, rarity, lines)
	local out = { }
	local function add(s) out[#out + 1] = s end
	local function sep() if out[#out] ~= "--------" then add("--------") end end
	local base = item.base or { }
	add("Item Class: " .. itemClass(item))
	local r = (rarity or "NORMAL"):lower()
	add("Rarity: " .. r:sub(1, 1):upper() .. r:sub(2))
	local bn = baseName(item) or ""
	if (rarity == "RARE" or rarity == "UNIQUE") and item.title then add(item.title); add(bn)
	elseif rarity == "MAGIC" then add((item.namePrefix or "") .. bn .. (item.nameSuffix or ""))
	else add(bn) end
	sep()
	if num(item.quality) and item.quality > 0 then add(string.format("Quality: +%d%%", item.quality)) end
	if item.charmLimit then add(string.format("Charm Slots: %d", item.charmLimit)) end
	if num(item.spiritValue) and item.spiritValue > 0 then add(string.format("Spirit: %d", item.spiritValue)) end
	local w = base.weapon and item.weaponData and item.weaponData[1]
	if w then
		if w.PhysicalMin and w.PhysicalDPS then add(string.format("Physical Damage: %d-%d", w.PhysicalMin, w.PhysicalMax)) end
		local ele = { }
		for _, e in ipairs({ "Fire", "Cold", "Lightning" }) do
			if w[e .. "DPS"] then ele[#ele + 1] = string.format("%d-%d (%s)", w[e .. "Min"], w[e .. "Max"], e:lower()) end
		end
		if #ele > 0 then add("Elemental Damage: " .. table.concat(ele, ", ")) end
		if w.ChaosDPS then add(string.format("Chaos Damage: %d-%d", w.ChaosMin, w.ChaosMax)) end
		if num(w.CritChance) then add(string.format("Critical Hit Chance: %.2f%%", w.CritChance)) end
		if num(w.AttackRate) then add(string.format("Attacks per Second: %.2f", w.AttackRate)) end
		if num(w.ReloadTime) then add(string.format("Reload Time: %.2f", w.ReloadTime)) end
	elseif base.armour and item.armourData then
		local level = build.characterLevel
		if base.armour.BlockChance and (item.armourData.BlockChance or 0) > 0 then
			add(string.format("Block chance: %d%%", item.armourData.BlockChance))
		end
		for _, p in ipairs({ { "Armour", "Armour" }, { "Evasion", "Evasion Rating" }, { "EnergyShield", "Energy Shield" } }) do
			local v = item:GetArmourDataValue(p[1], level)
			if v > 0 then add(string.format("%s: %d", p[2], v)) end
		end
	end
	sep()
	local req = item.requirements or { }
	local reqs = { }
	if num(req.level) and req.level > 1 then reqs[#reqs + 1] = "Level " .. req.level end
	for _, a in ipairs({ { "str", "Str" }, { "dex", "Dex" }, { "int", "Int" } }) do
		local v = req[a[1] .. "Mod"] or req[a[1]]
		if num(v) and v > 0 then reqs[#reqs + 1] = string.format("%d %s", v, a[2]) end
	end
	if #reqs > 0 then add("Requires: " .. table.concat(reqs, ", ")); sep() end
	if num(item.itemSocketCount) and item.itemSocketCount > 0 then
		add("Sockets:" .. string.rep(" S", item.itemSocketCount)); sep()
	end
	if num(item.itemLevel) then add("Item Level: " .. item.itemLevel); sep() end
	for _, kinds in ipairs({ { enchant = true, rune = true }, { implicit = true },
		{ fractured = true, explicit = true, desecrated = true, crafted = true, mutated = true } }) do
		local any = false
		for _, l in ipairs(lines) do
			if kinds[l.k] then add(l.t .. (SECTION_SUFFIX[l.k] or "")); any = true end
		end
		if any then sep() end
	end
	if item.corrupted then add("Corrupted") end
	if out[#out] == "--------" then out[#out] = nil end
	return table.concat(out, "\n")
end

-- An equipped item as the Character tab shows it: PoB's tooltip mod lines (current variant, rolls
-- applied, colour codes stripped), each tagged with where it comes from.
local function itemView(slot, item)
	local lines = { }
	local kinds = { "enchant", "rune", "implicit", "explicit" }
	for i, list in ipairs({ item.enchantModLines, item.runeModLines, item.implicitModLines, item.explicitModLines }) do
		for _, ml in ipairs(list or { }) do
			local n = item:GetModLineVariantCount(ml)
			local text = n > 0 and itemLib.formatModLine(ml, nil, true)
			if text then
				text = text:gsub("%^x%x%x%x%x%x%x", ""):gsub("%^%d", "")
				local k = (ml.fractured and "fractured") or (ml.desecrated and "desecrated") or (ml.crafted and "crafted")
					or (ml.mutated and "mutated") or kinds[i]
				for _ = 1, n do lines[#lines + 1] = { t = text, k = k, unsupported = ml.extra and true or nil } end
			end
		end
	end
	local rarity = item.rarity == "RELIC" and "UNIQUE" or item.rarity
	local node = slot.nodeId
	return {
		slot = slot.slotName, name = item.name,
		title = (rarity == "RARE" or rarity == "UNIQUE") and item.title or nil,
		base = baseName(item), rarity = rarity and rarity:lower() or nil,
		text = itemText(item, rarity, lines),
		quality = num(item.quality) and item.quality > 0 and item.quality or nil,
		ilvl = num(item.itemLevel), corrupted = item.corrupted or nil,
		set = slot.weaponSet,
		-- a tree socket counts only while its node is allocated
		inactive = (node and not build.spec.allocNodes[node]) or nil,
		lines = lines,
	}
end

-- The character level a skill group's gems need (the highest `levelRequirement` of the gems'
-- current levels), when that is above the build's level: a group the character can't use. PoB's
-- character import keeps the build's old skill groups unless "Delete existing skills" is ticked, so
-- pasting a second character over a PoB build carries the first one's skills (e.g. a level 14
-- Huntress with a Witchhunter's level 20 gems, each group twice). nil = usable.
local function groupNeedsLevel(group)
	local need = 0
	for _, gem in ipairs(group.gemList or { }) do
		local levels = gem.enabled ~= false and gem.gemData and gem.gemData.grantedEffect and gem.gemData.grantedEffect.levels
		local l = levels and levels[gem.level]
		if l and (l.levelRequirement or 0) > need then need = l.levelRequirement end
	end
	return need > (build.characterLevel or 1) and need or nil
end

local function summary()
	local spec = build.spec
	local nodes = 0
	-- the allocated passives by id, for the Character tab's "what changes" (notables and keystones by
	-- name, the rest counted): kind keystone | notable | small, `asc` on ascendancy nodes
	local passives = { }
	for id, node in pairs(spec.allocNodes) do
		if node.type ~= "ClassStart" and node.type ~= "AscendClassStart" then
			nodes = nodes + 1
			local kind = (node.type == "Keystone" and "keystone") or (node.type == "Notable" and "notable") or "small"
			local name = node.dn
			if node.isAttribute and spec.hashOverrides and spec.hashOverrides[id] then name = spec.hashOverrides[id].dn or name end
			passives[#passives + 1] = obj({ id = id, name = name or tostring(id), kind = kind, asc = node.ascendancyName and true or nil })
		end
	end
	table.sort(passives, function(a, b) return a.id < b.id end)
	local items = { }
	for _, slot in ipairs(build.itemsTab.orderedSlots) do
		local item = build.itemsTab.items[slot.selItemId]
		if item then items[#items + 1] = itemView(slot, item) end
	end
	local main = build.skillsTab.socketGroupList[build.mainSocketGroup]
	local mainSkill = main and (main.displayLabel or (main.gemList[1] and main.gemList[1].nameSpec)) or nil
	local stats = { }
	for _, s in ipairs(STATS) do stats[#stats + 1] = { stat = s.stat, label = s.label, lower_better = s.lower_better or false } end
	-- enabled skill groups the character is too low a level for (see groupNeedsLevel)
	local unusable = { }
	for _, g in ipairs(build.skillsTab.socketGroupList) do
		local need = g.enabled ~= false and groupNeedsLevel(g)
		if need then
			unusable[#unusable + 1] = { label = g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec) or "?", needs_level = need }
		end
	end
	return {
		class = spec.curClassName, ascendancy = spec.curAscendClassName ~= "None" and spec.curAscendClassName or nil,
		level = build.characterLevel, nodes = nodes, passives = passives, main_skill = mainSkill, items = items,
		dps_stat = dpsStat(), stats = stats, base = pick(base),
		weapon_set = build.itemsTab.activeItemSet.useSecondWeaponSet and 2 or 1,
		unusable_skills = #unusable > 0 and unusable or nil,
	}
end

local function groupLabel(g)
	return g and (g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec)) or nil
end

-- PoB's character import makes the skill group with the most gems the main skill
-- (ImportTab:GuessMainSocketGroup), often a buff with many supports and no DPS (e.g. Sorcery Ward,
-- 0 DPS, over His Scattering Calamity's 44,546 and Crossbow Shot's 19,777). Everything here reads the main skill's DPS (Character tab, Trade's "vs your
-- build", Find best, the Tree tab's default), so when it has none and another usable skill does,
-- the strongest takes over in the loaded build. Full DPS builds are left alone (the main skill
-- doesn't decide their DPS). Returns PoB's main skill's label when it was replaced.
local function strongestMain()
	if dpsStat() == "FullDPS" or (num(base.CombinedDPS) or 0) > 0 then return nil end
	local orig = build.mainSocketGroup
	local best, bestDps = nil, 0
	for i, g in ipairs(build.skillsTab.socketGroupList) do
		if i ~= orig and g.enabled ~= false and #(g.gemList or { }) > 0 and not groupNeedsLevel(g) then
			local d = groupDps(i)
			if d > bestDps then best, bestDps = i, d end
		end
	end
	build.mainSocketGroup = best or orig
	build.buildFlag = true
	refresh()
	return best and (groupLabel(build.skillsTab.socketGroupList[orig]) or "none") or nil
end

-- The skill the user chose for a character (Character tab "DPS skill", `dps_skill` = its label): the
-- first enabled, usable group with that label becomes the main skill. Returns PoB's main skill's
-- label when it was another group, and whether the label was found.
local function chosenMain(label)
	local orig = build.mainSocketGroup
	for i, g in ipairs(build.skillsTab.socketGroupList) do
		if g.enabled ~= false and #(g.gemList or { }) > 0 and not groupNeedsLevel(g) and groupLabel(g) == label then
			if i == orig then return nil, true end
			build.mainSocketGroup = i
			build.buildFlag = true
			refresh()
			return groupLabel(build.skillsTab.socketGroupList[orig]) or "none", true
		end
	end
	return nil, false
end

-- A skill group's gems as the Character tab's Skills view shows them: name, level, quality,
-- support or not, switched off in PoB or not. A gem PoB doesn't know (no gemData) keeps its name.
local function groupGems(g)
	local gems = { }
	for _, gem in ipairs(g.gemList or { }) do
		local eff = gem.gemData and gem.gemData.grantedEffect
		gems[#gems + 1] = { name = gem.nameSpec or (eff and eff.name) or "?", level = gem.level, quality = (gem.quality or 0) > 0 and gem.quality or nil,
			support = (eff and eff.support) or nil, disabled = gem.enabled == false or nil, unknown = gem.gemData == nil or nil }
	end
	return gems
end

-- The build's enabled skill groups with gems, for the Character tab's "DPS skill" picker and Skills
-- view (no DPS: it would cost a recalculation each; the Tree tab's `skills` has it). `from` = what
-- grants a skill that isn't a gem: an item (its name), a passive, or the weapon's default attack.
local function groupFrom(g)
	if g.sourceItem then return g.sourceItem.title or g.sourceItem.name end
	if g.sourceNode then return g.sourceNode.dn end
	if g.source == "Default Attack" then return "the weapon's default attack" end
	return nil
end

local function skillGroups()
	local list = { }
	for i, g in ipairs(build.skillsTab.socketGroupList) do
		if g.enabled ~= false and #(g.gemList or { }) > 0 then
			list[#list + 1] = { index = i, label = groupLabel(g) or ("group " .. i), needs_level = groupNeedsLevel(g) or nil,
				main = i == build.mainSocketGroup or nil, from = groupFrom(g), gems = groupGems(g) }
		end
	end
	return list
end

local function load(code, dpsSkill)
	local xml, err = pobCodeToXML(code or "")
	if not xml then return { ok = false, error = err } end
	loadBuildFromXML(xml, "build")
	refresh()
	local replaced, found
	if dpsSkill then replaced, found = chosenMain(dpsSkill) end
	if not found then replaced = strongestMain() end
	local s = summary()
	s.pob_main_skill = replaced
	s.dps_skill_chosen = found or nil
	s.dps_skill_missing = (dpsSkill and not found) and dpsSkill or nil
	s.skill_groups = skillGroups()
	return { ok = true, build = s }
end

-- A character from GGG's character API (`GET /character/poe2/<name>`, the response's `character`)
-- made into a build by PoB's own importer, the way its Import tab does it: passive tree and jewels,
-- then items and skills, with "Delete jewels / skills / equipment" ticked (PoB's defaults), so
-- nothing of an earlier build carries over. With `code` the import goes into that build (its
-- configuration and main-skill choices kept where PoB keeps them on a re-import), else a new one.
-- The code records the character as PoB does (Import lastCharacterHash = sha1 of its name).
local function importCharacter(req)
	local char = req.character
	if type(char) ~= "table" or type(char.passives) ~= "table" or type(char.equipment) ~= "table" then
		return { ok = false, error = "not a character from the character API" }
	end
	if req.code then
		local r = load(req.code)
		if not r.ok then return r end
	else
		newBuild()
		runCallback("OnFrame")
	end
	local tab = build.importTab
	local function mainLabel()
		local g = build.skillsTab.socketGroupList[build.mainSocketGroup]
		return g and (g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec)) or nil
	end
	local before = req.code and mainLabel()
	tab.controls.charImportTreeClearJewels.state = true
	tab.controls.charImportItemsClearSkills.state = true
	tab.controls.charImportItemsClearItems.state = true
	tab.controls.charImportItemsIgnoreWeaponSwap.state = false
	char.jewels = char.jewels or { }
	char.skills = char.skills or { }
	local ok, err = xpcall(function()
		tab:ImportPassiveTreeAndJewels(char)
		build.calcsTab:BuildOutput()
		tab:ImportItemsAndSkills(char)
	end, debug.traceback)
	if not ok then return { ok = false, error = "PoB's importer: " .. tostring(err) } end
	-- PoB keeps the main skill of a re-import by its socket group; when the build imported into had
	-- another main skill (not this character, or the skill is gone) it keeps only the index: guess
	-- the way it does for a new build instead
	if before and mainLabel() ~= before then
		build.mainSocketGroup = tab:GuessMainSocketGroup()
		build.calcsTab:BuildOutput(true)
	end
	tab.lastRealm = "PoE2"
	tab.lastLeague = char.league
	tab.lastCharacterHash = common.sha1(char.name or "")
	build.buildFlag = true
	runCallback("OnFrame")
	local code = pobBuildCode()
	local r = load(code)
	if not r.ok then return r end
	r.code = code
	return r
end

-- Slots an item can replace in the active weapon set (as the item tooltip compares them).
-- Flasks, charms and jewels aren't scored (charms are toggled, jewels need a socket choice).
local function slotsFor(item)
	local tab = build.itemsTab
	local weaponSet = build.calcsTab.mainEnv and build.calcsTab.mainEnv.weaponSet
		or (tab.activeItemSet.useSecondWeaponSet and 2 or 1)
	local slots = { }
	for name, slot in pairs(tab.slots) do
		if not name:match("^Jewel") and not name:match("^Flask") and not name:match("^Charm")
			and tab:IsItemValidForSlot(item, name) and not slot.inactive
			and (not slot.weaponSet or slot.weaponSet == weaponSet) and (slot.weaponSet or slot.shown()) then
			slots[#slots + 1] = name
		end
	end
	table.sort(slots)
	return slots
end

local function scoreOne(entry)
	-- `text`: the game's own item text (a copied item; PoB reads Ctrl+C and Ctrl+Alt+C), else a trade fetch item.
	local text = entry.text or tradeItemToText(entry.item)
	local item = new("Item"):Item(text)
	if not item.base then return { id = entry.id, text = text, error = "PoB doesn't know this base type" } end
	local slots = slotsFor(item)
	if #slots == 0 then return { id = entry.id, text = text, error = "no slot in this build takes it" } end
	local res = { }
	for _, name in ipairs(slots) do
		local current = build.itemsTab.items[build.itemsTab.slots[name].selItemId]
		local output = calc({ repSlotName = name, repItem = item })
		res[#res + 1] = { slot = name, replaces = current and current.name or nil, stats = pick(output) }
	end
	return { id = entry.id, text = text, slots = res }
end

local function score(items)
	if not calc then return { ok = false, error = "no build loaded" } end
	local results = { }
	for _, entry in ipairs(items or { }) do
		local ok, r = pcall(scoreOne, entry)
		results[#results + 1] = ok and r or { id = entry.id, error = "PoB: " .. tostring(r) }
	end
	return { ok = true, results = results }
end

---------------------------------------------------------------------------------------------
-- Passive tree (tree.lua, search in treeopt.lua).
local treeCmds = assert(loadfile(here .. "/tree.lua"))(assert(loadfile(here .. "/treeopt.lua"))())({
	num = num, obj = obj, pick = pick, STATS = STATS, dpsStat = dpsStat, refresh = refresh, groupNeedsLevel = groupNeedsLevel, groupDps = groupDps,
	calculator = function() return calc, base end,
})

-- "Find best" weights for a slot (findbest.lua).
local findCmds = assert(loadfile(here .. "/findbest.lua"))()({ num = num, obj = obj, STATS = STATS, dpsStat = dpsStat, itemView = itemView, refresh = refresh, groupNeedsLevel = groupNeedsLevel,
	calculator = function() return calc, base end })

-- Gem advice for the DPS skill: supports' worth, supports to add, level / quality (gems.lua).
local gemCmds = assert(loadfile(here .. "/gems.lua"))()({ num = num, obj = obj, dpsStat = dpsStat, groupLabel = groupLabel,
	calculator = function() return calc, base end })

-- Planned characters: level, items into slots, gear templates (plans.lua).
local planCmds = assert(loadfile(here .. "/plans.lua"))({ num = num, load = load })

-- A {"cmd":"stop"} line waiting on stdin (polled without blocking while an optimise runs).
local stdinReady, stdinWait
do
	local ffi = require("ffi")
	if ffi.os == "Windows" then
		-- no poll() on a pipe: PeekNamedPipe says how many bytes wait on stdin (the app's anonymous pipe);
		-- a broken pipe (the app went away) counts as ready, so the read sees end of file as on Linux
		pcall(ffi.cdef, [[
			void *GetStdHandle(unsigned long n);
			int PeekNamedPipe(void *h, void *buf, unsigned long size, unsigned long *read, unsigned long *avail, unsigned long *left);
			void Sleep(unsigned long ms);
		]])
		local h = ffi.C.GetStdHandle(4294967286) -- STD_INPUT_HANDLE, (DWORD)-10
		local avail = ffi.new("unsigned long[1]")
		stdinReady = function()
			avail[0] = 0
			if ffi.C.PeekNamedPipe(h, nil, 0, nil, avail, nil) == 0 then return true end
			return avail[0] > 0
		end
		stdinWait = function(ms)
			local waited = 0
			while not stdinReady() do
				if waited >= ms then return false end
				ffi.C.Sleep(10)
				waited = waited + 10
			end
			return true
		end
	else
		pcall(ffi.cdef, "struct wl_pollfd { int fd; short events; short revents; }; int poll(struct wl_pollfd *fds, unsigned long nfds, int timeout);")
		local pfd = ffi.new("struct wl_pollfd[1]")
		stdinReady = function()
			pfd[0].fd, pfd[0].events, pfd[0].revents = 0, 1, 0 -- POLLIN
			return ffi.C.poll(pfd, 1, 0) > 0
		end
		-- a line within `ms` milliseconds
		stdinWait = function(ms)
			pfd[0].fd, pfd[0].events, pfd[0].revents = 0, 1, 0
			return ffi.C.poll(pfd, 1, ms) > 0
		end
	end
end
local selftest = false -- no stop requests while a selftest runs (stdin may be closed)
-- stdin unbuffered: poll() looks at the descriptor, so a line read ahead into a buffer would go unseen
-- (a worker's reply after a stop, say)
io.stdin:setvbuf("no")
local stopFlag = false
local function stopRequested()
	if stopFlag then return true end
	if selftest or not stdinReady() then return false end
	local line = io.stdin:read("*l")
	if not line then stopFlag = true return true end -- stdin closed: the app went away
	local req = json.decode(line)
	if type(req) == "table" and req.cmd == "stop" then stopFlag = true end
	return stopFlag
end
-- An optimise with workers: `tasks` ({id, set}) go to the app on a "\30WT" line, which has worker
-- sidecars regrow them and writes each back as {"cmd":"regrown","id","set"} (or "error"). Every reply
-- is read before returning, even after a stop (it ends the run once the batch is in), so none is left
-- to be taken for the next request. → id → set ids (false for an error).
local function dispatch(tasks)
	out:write("\30WT ", json.encode({ tasks = tasks }), "\n")
	out:flush()
	local got, left = { }, #tasks
	while left > 0 do
		-- a heartbeat every 10 s while the workers regrow: the app gives up on a sidecar silent for 120 s,
		-- and a batch of large cuts can take longer
		while not selftest and not stdinWait(10000) do
			sendProgress({ heartbeat = true, waiting = left })
		end
		local line = io.stdin:read("*l")
		if not line then stopFlag = true break end
		local r = json.decode(line)
		if type(r) == "table" then
			if r.cmd == "stop" then stopFlag = true
			elseif r.cmd == "regrown" and r.id then
				if got[r.id] == nil then left = left - 1 end
				got[r.id] = type(r.set) == "table" and r.set or false
			end
		end
	end
	return got
end

local function handle(req)
	if req.cmd == "ping" then return { ok = true }
	elseif req.cmd == "load" then return load(req.code, req.dps_skill)
	elseif req.cmd == "import_character" then return importCharacter(req)
	elseif req.cmd == "score" then return score(req.items)
	elseif req.cmd == "find_best" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return findCmds.findBest(req)
	elseif req.cmd == "gems" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return gemCmds.gems(req)
	elseif req.cmd == "tree" then
		-- fresh: PoB's default build (no build saved); it isn't scored against
		if req.fresh or not build or not build.spec then newBuild(); runCallback("OnFrame"); calc, base = nil, nil end
		return { ok = true, tree = treeCmds.export(req.part) }
	elseif req.cmd == "skills" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return treeCmds.skills()
	elseif req.cmd == "variant" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return treeCmds.variant()
	elseif req.cmd == "apply" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return treeCmds.apply(req)
	elseif req.cmd == "planner" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return treeCmds.planner(req)
	elseif req.cmd == "set_level" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return planCmds.setLevel(req)
	elseif req.cmd == "equip" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return planCmds.equip(req)
	elseif req.cmd == "unequip" then
		if not calc then return { ok = false, error = "no build loaded" } end
		return planCmds.unequip(req)
	elseif req.cmd == "archetypes" then
		if not build or not build.spec then newBuild(); runCallback("OnFrame") end
		return planCmds.archetypes()
	elseif req.cmd == "template" then
		return planCmds.template(req)
	elseif req.cmd == "optimise" then
		if not calc then return { ok = false, error = "no build loaded" } end
		stopFlag = false
		return treeCmds.optimise(req, sendProgress, stopRequested, dispatch)
	end
	return { ok = false, error = "unknown command " .. tostring(req.cmd) }
end

---------------------------------------------------------------------------------------------
-- The test build: level 90 Ranger with the fixtures' bow and ring, Lightning Arrow as skill 2
-- (the bow's Bow Shot is the main skill). DIR = src-tauri/src/trade/testdata.
local function benchBuild(dir)
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	newBuild()
	for _, name in ipairs({ "bow_three_augments.txt", "rare_ring_chaos_res.txt" }) do
		build.itemsTab:CreateDisplayItemFromRaw(read(dir .. "/items/" .. name))
		build.itemsTab:AddDisplayItem()
		runCallback("OnFrame")
	end
	build.skillsTab:PasteSocketGroup("Lightning Arrow 20/0  1")
	build.controls.characterLevel:SetText("90", true)
	runCallback("OnFrame")
end

if arg[1] == "--bench-code" then
	-- Prints the test build as a code (saved as src-tauri/pob/testdata/bench_build.txt).
	benchBuild(assert(arg[2], "--bench-code TESTDATA_DIR"))
	out:write(pobBuildCode(), "\n")
	return
end

if arg[1] == "--selftest" then
	-- Converts every saved fetch sample, checks PoB parses it with all its mod lines, and scores
	-- them against the test build, exported and loaded as a code (the same path as a pasted
	-- build).
	local dir = assert(arg[2], "--selftest TESTDATA_DIR (src-tauri/src/trade/testdata)")
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	benchBuild(dir)
	local loaded = handle({ cmd = "load", code = pobBuildCode() })
	assert(loaded.ok, loaded.error)
	local b = loaded.build
	print(string.format("build: %s level %d, main skill %s, dps stat %s, %d stats, base DPS %.1f Life %s",
		b.class, b.level, tostring(b.main_skill), b.dps_stat, #b.stats, b.base[b.dps_stat] or 0, tostring(b.base.Life)))
	assert(handle({ cmd = "load", code = "not a code" }).ok == false, "garbage accepted as a build")

	local failures = 0
	for _, file in ipairs({ "fetch_rare_bow.json", "fetch_unique.json", "fetch_rare_armour.json", "fetch_magic_ring.json" }) do
		local resp = assert(json.decode(read(dir .. "/" .. file)))
		local entries = { }
		for _, r in ipairs(resp.result) do entries[#entries + 1] = { id = r.id, item = r.item } end
		-- through the JSON protocol, as the app sends it
		local scored = handle(json.decode(json.encode({ cmd = "score", items = entries })))
		assert(scored.ok, scored.error)
		for i, r in ipairs(scored.results) do
			local it = entries[i].item
			local want = #(it.explicitMods or { }) + #(it.implicitMods or { }) + #(it.runeMods or { }) + #(it.enchantMods or { })
			local parsed = new("Item"):Item(r.text or "")
			local got = #(parsed.explicitModLines or { }) + #(parsed.implicitModLines or { }) + #(parsed.enchantModLines or { })
				+ #(parsed.runeModLines or { })
			-- the unique sample is a focus: a bow build has no slot for it
			local expected = file == "fetch_unique.json" and r.error == "no slot in this build takes it"
			local bad = (r.error ~= nil and not expected) or got < want or not parsed.base
			if bad then failures = failures + 1 end
			local slots = { }
			for _, s in ipairs(r.slots or { }) do
				local d = s.stats[b.dps_stat] and b.base[b.dps_stat] and b.base[b.dps_stat] > 0
					and (s.stats[b.dps_stat] / b.base[b.dps_stat] - 1) * 100 or 0
				slots[#slots + 1] = string.format("%s %+.1f%% DPS, Life %s", s.slot, d, tostring(s.stats.Life))
			end
			print(string.format("%s %-34s mods %d/%d  %s%s", bad and "FAIL" or "ok  ", file .. "#" .. i, got, want,
				table.concat(slots, "; "), r.error and ("  error: " .. r.error) or ""))
		end
	end
	assert(failures == 0, failures .. " item(s) failed")
	print("selftest OK")
	return
end

if arg[1] == "--import-selftest" then
	-- A character API response (testdata/character_api.json: a level 14 Huntress, name and ids
	-- anonymised) through PoB's importer: into a new build, then over the bench build, whose
	-- skills and items must not carry over; the code records the character's name hash.
	selftest = true
	local dir = assert(arg[2], "--import-selftest POB_TESTDATA_DIR (src-tauri/pob/testdata)")
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	local char = json.decode(read(dir .. "/character_api.json")).character
	local function check(r, label)
		assert(r.ok, label .. ": " .. tostring(r.error))
		local b = r.build
		assert(b.class == "Huntress" and b.level == 14, label .. ": " .. tostring(b.class) .. " " .. tostring(b.level))
		assert(#b.items >= 9, label .. ": " .. #b.items .. " items")
		assert(b.nodes > 0, label .. ": no passives")
		assert(not b.unusable_skills, label .. ": skills the character can't use")
		local xml = pobCodeToXML(r.code)
		assert(xml:find('lastCharacterHash="' .. common.sha1("Test Huntress") .. '"', 1, true), label .. ": no character hash")
		print(string.format("%s: %s %d, %d passives, %d items, main skill %s, %s %.0f, EHP %.0f",
			label, b.class, b.level, b.nodes, #b.items, tostring(b.main_skill), b.dps_stat, b.base[b.dps_stat] or 0, b.base.TotalEHP or 0))
		return b
	end
	local fresh = check(handle({ cmd = "import_character", character = char }), "new build")
	local over = check(handle({ cmd = "import_character", character = char, code = read(dir .. "/bench_build.txt") }), "over the bench build")
	assert(over.main_skill == fresh.main_skill, "main skill " .. tostring(over.main_skill) .. " vs " .. tostring(fresh.main_skill))
	assert(#over.items == #fresh.items, "bench items carried over: " .. #over.items .. " vs " .. #fresh.items)
	for _, it in ipairs(over.items) do assert(not (it.name or ""):find("Bow"), "bench bow carried over") end
	assert(not handle({ cmd = "import_character", character = { name = "x" } }).ok, "accepted a non-character")
	print("import selftest OK")
	return
end

if arg[1] == "--plan-selftest" then
	-- Plans: every template at levels 30 and 90 (bases, mods and gems PoB reads, a DPS above 0),
	-- a level change re-levelling gems, an item put in and taken out of a slot.
	selftest = true
	local dir = assert(arg[2], "--plan-selftest POB_TESTDATA_DIR (src-tauri/pob/testdata)")
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	local list = handle({ cmd = "archetypes" }); assert(list.ok, list.error)
	assert(#list.archetypes >= 5 and #list.classes >= 6, "archetypes / classes")
	local function gemLevel()
		local g = build.skillsTab.socketGroupList[1]
		return g and g.gemList[1] and g.gemList[1].level
	end
	for _, a in ipairs(list.archetypes) do
		for _, level in ipairs({ 30, 90 }) do
			for _, mods in ipairs({ "rare-2", "bare" }) do
				local t = handle({ cmd = "template", archetype = a.id, level = level, mods = mods })
				assert(t.ok, a.id .. ": " .. tostring(t.error))
				local b = t.build
				assert(b.level == level, a.id .. " level " .. tostring(b.level))
				assert(b.ascendancy == a.ascendancy, a.id .. " ascendancy " .. tostring(b.ascendancy))
				assert(#t.items >= 9, a.id .. ": " .. #t.items .. " items")
				for _, n in ipairs(t.notes) do assert(not n:find("PoB has no gem") and not n:find("couldn't read") and not n:find("no .* base at level"), a.id .. ": " .. n) end
				local dps = b.base[b.dps_stat] or 0
				assert(dps > 0, a.id .. " has no DPS at level " .. level)
				local unsupported = 0
				for _, it in ipairs(b.items) do for _, l in ipairs(it.lines) do
					if l.unsupported then unsupported = unsupported + 1; print("    unsupported: " .. it.slot .. ": " .. l.t) end
				end end
				print(string.format("%-26s %-6s level %d: %s %.0f, EHP %.0f, Life %.0f, ES %.0f, gem level %d, %d notes, %d unsupported lines",
					a.id, mods, level, b.dps_stat, dps, b.base.TotalEHP or 0, b.base.Life or 0, b.base.EnergyShield or 0, gemLevel(), #t.notes, unsupported))
				if mods == "rare-2" and level == 90 then for _, n in ipairs(t.notes) do print("    " .. n) end end
			end
		end
	end
	-- a level change on a pasted build: gems follow, the code loads at the new level
	local l = handle({ cmd = "load", code = read(dir .. "/bench_build.txt") }); assert(l.ok, l.error)
	local s30 = handle({ cmd = "set_level", level = 30 }); assert(s30.ok, s30.error)
	assert(s30.build.level == 30 and s30.regemmed >= 1, "set_level 30: level " .. tostring(s30.build.level) .. ", " .. tostring(s30.regemmed) .. " gems")
	print(string.format("bench build at level 30: %d gems re-levelled, %s %.0f → %.0f", s30.regemmed, l.build.dps_stat,
		l.build.base[l.build.dps_stat] or 0, s30.build.base[s30.build.dps_stat] or 0))
	-- an item into a slot, then out
	local ring = read(dir .. "/../../src/trade/testdata/items/rare_ring_chaos_res.txt")
	local e = handle({ cmd = "equip", slot = "Ring 2", text = ring }); assert(e.ok, e.error)
	local n2 = 0
	for _, it in ipairs(e.build.items) do if it.slot == "Ring 2" then n2 = n2 + 1 end end
	assert(n2 == 1, "ring 2 not equipped")
	assert(not handle({ cmd = "equip", slot = "Helmet", text = ring }).ok, "a ring went on the helmet slot")
	local u = handle({ cmd = "unequip", slot = "Ring 2" }); assert(u.ok, u.error)
	for _, it in ipairs(u.build.items) do assert(it.slot ~= "Ring 2", "ring 2 still there") end
	-- the Craft tab's advanced item text (craftSim itemText: "{ Prefix Modifier … }" headers, rolls with ranges)
	local adv = handle({ cmd = "equip", slot = "Ring 2", text = read(dir .. "/craft_ring_advanced.txt") }); assert(adv.ok, adv.error)
	local lines, life = 0, false
	for _, it in ipairs(adv.build.items) do
		if it.slot == "Ring 2" then
			for _, l in ipairs(it.lines) do
				assert(not l.unsupported, "unsupported: " .. l.t)
				lines = lines + 1
				if l.t == "+117 to maximum Life" then life = true end
			end
		end
	end
	assert(lines == 7 and life, "advanced text: " .. lines .. " lines, rolled life " .. tostring(life))
	print("advanced item text: 7 lines, rolls read")
	print("plan selftest OK")
	return
end

if arg[1] == "--variant-selftest" then
	-- Tree variants: the test tree's main-tree points and attribute choices, applied to the bench
	-- build (same class and items, no tree) and to the tree build itself, give back the same
	-- variant, PoB keeps every node, and the loaded build is restored after an apply.
	selftest = true
	local dir = assert(arg[2], "--variant-selftest POB_TESTDATA_DIR (src-tauri/pob/testdata)")
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	local treeCode, benchCode = read(dir .. "/tree_build.txt"), read(dir .. "/bench_build.txt")
	local function same(a, b, label)
		assert(#a.nodes == #b.nodes, label .. ": " .. #a.nodes .. " vs " .. #b.nodes .. " nodes")
		for i = 1, #a.nodes do assert(a.nodes[i] == b.nodes[i], label .. ": node lists differ") end
		for k, v in pairs(a.attrs) do assert(b.attrs[k] == v, label .. ": attribute " .. k .. " " .. v .. " vs " .. tostring(b.attrs[k])) end
		for k in pairs(b.attrs) do assert(a.attrs[k], label .. ": extra attribute " .. k) end
	end
	local l = handle({ cmd = "load", code = treeCode }); assert(l.ok, l.error)
	local base = l.build.base
	local v = handle({ cmd = "variant" }).variant
	local na = 0
	for _ in pairs(v.attrs) do na = na + 1 end
	print(string.format("variant: %d nodes, %d attribute choices", #v.nodes, na))
	assert(#v.nodes == 100, "test tree has 100 points")
	-- onto itself: same tree, same stats
	local a = handle({ cmd = "apply", nodes = v.nodes, attrs = v.attrs }); assert(a.ok, a.error)
	assert(#a.dropped == 0, "dropped on itself")
	same(v, handle({ cmd = "variant" }).variant, "restored")
	local l2 = handle({ cmd = "load", code = a.code }); assert(l2.ok, l2.error)
	same(v, handle({ cmd = "variant" }).variant, "applied to itself")
	assert(math.abs((l2.build.base.CombinedDPS or 0) - (base.CombinedDPS or 0)) <= 1e-6 * math.max(1, base.CombinedDPS or 0), "stats changed")
	-- onto the bench build (no tree)
	local lb = handle({ cmd = "load", code = benchCode }); assert(lb.ok, lb.error)
	assert(#handle({ cmd = "variant" }).variant.nodes == 0, "bench build has a tree")
	local b = handle({ cmd = "apply", nodes = v.nodes, attrs = v.attrs }); assert(b.ok, b.error)
	assert(#b.dropped == 0, #b.dropped .. " dropped on the bench build")
	assert(#handle({ cmd = "variant" }).variant.nodes == 0, "bench build not restored")
	local lb2 = handle({ cmd = "load", code = b.code }); assert(lb2.ok, lb2.error)
	same(v, handle({ cmd = "variant" }).variant, "applied to the bench build")
	print(string.format("bench %s %.0f → with the variant %.0f (the tree build: %.0f)", lb.build.dps_stat, lb.build.base[lb.build.dps_stat] or 0,
		lb2.build.base[lb2.build.dps_stat] or 0, base[l.build.dps_stat] or 0))
	-- the first node cut off: whatever hangs only on it doesn't connect and is reported
	local cut = { }
	for i = 2, #v.nodes do cut[#cut + 1] = v.nodes[i] end
	assert(handle({ cmd = "load", code = treeCode }).ok)
	local d = handle({ cmd = "apply", nodes = cut, attrs = v.attrs }); assert(d.ok, d.error)
	print(string.format("without node %d: %d dropped", v.nodes[1], #d.dropped))
	print("variant selftest ok")
	return
end

if arg[1] == "--tree-selftest" then
	-- The tree commands on testdata/tree_build.txt (the bench build with 100 points allocated):
	-- export shape, an improve run and a scratch run with required / avoided nodes, each result
	-- checked connected and within budget by re-importing its build code, and the build restored.
	selftest = true
	local dir = assert(arg[2], "--tree-selftest POB_TESTDATA_DIR (src-tauri/pob/testdata)")
	local seconds = tonumber(arg[3] or "60")
	local function read(path) local f = assert(io.open(path, "rb")); local s = f:read("*a"); f:close(); return s end
	local code = read(dir .. "/tree_build.txt")
	local loaded = handle({ cmd = "load", code = code })
	assert(loaded.ok, loaded.error)
	local before = loaded.build.base
	local t = handle({ cmd = "tree" }).tree
	local arcs = 0
	for _, e in ipairs(t.edges) do if e[5] then arcs = arcs + 1 end end
	print(string.format("tree %s: %d nodes, %d edges (%d arcs), %d classes, class %s start %d, %d points",
		t.version, #t.nodes, #t.edges, arcs, #t.classes, t.class, t.start, t.points))
	assert(#t.nodes > 4000 and #t.edges > 4000 and arcs > 1000 and #t.classes >= 8, "tree export too small")
	assert(t.class == "Ranger" and t.points == 100, "unexpected test build")
	-- level 90: 89 + 24 quest points, no weapon-set points
	assert(t.level == 90 and t.quest_points == 24 and t.weapon_points == 0 and t.available == 113,
		"points at level: " .. tostring(t.available) .. " at level " .. tostring(t.level))
	-- quest points by zone level (PoB's quest data): 2 by level 10, 4 by 12, all 24 by 64
	local ql = t.quest_levels or { }
	assert(#ql > 0 and ql[1][1] == 10 and ql[1][2] == 2 and ql[#ql][2] == 24 and ql[#ql][1] <= 90 and t.weapon_allowed == 24,
		"quest levels: " .. json.encode(ql))

	local byId = { }
	for _, n in ipairs(t.nodes) do byId[n.id] = n end
	local adj = { }
	for _, e in ipairs(t.edges) do
		adj[e[1]] = adj[e[1]] or { }; adj[e[2]] = adj[e[2]] or { }
		table.insert(adj[e[1]], e[2]); table.insert(adj[e[2]], e[1])
	end
	-- loads a result's code and checks its main-tree allocation is the result's and connected
	local function checkCode(r, label)
		local l = handle({ cmd = "load", code = r.code })
		assert(l.ok, label .. ": result code didn't load: " .. tostring(l.error))
		local t2 = handle({ cmd = "tree" }).tree
		local alloc = { }
		for _, id in ipairs(t2.alloc) do alloc[id] = true end
		for _, id in ipairs(r.nodes) do assert(alloc[id], label .. ": node " .. id .. " missing from the code") end
		assert(t2.points == r.points, label .. ": code has " .. t2.points .. " points, result " .. r.points)
		assert(#t2.floating == 0, label .. ": " .. #t2.floating .. " allocated nodes not connected to the start")
		assert(#r.dropped == 0, label .. ": PoB dropped " .. #r.dropped .. " nodes on import")
		assert(r.points <= r.budget, label .. ": over budget")
		local d = r.after[r.dps_stat] or 0
		assert(math.abs(d - (r.check_dps or 0)) <= 1e-6 * math.max(1, d), label .. ": search DPS " .. tostring(r.check_dps) .. " vs full recalculation " .. d)
		assert(math.abs(r.objective - r.objective_search) <= 1e-6 * math.max(1, math.abs(r.objective)), label .. ": objective mismatch")
		return alloc
	end
	local function show(r, label)
		print(string.format("%s: %d/%d points, +%d −%d, objective %.3f → %.3f, %s %.0f → %.0f, EHP %.0f → %.0f, %d evals %.1f ms each, %.1f s%s",
			label, r.points, r.budget, #r.added, #r.removed, r.objective_before, r.objective, r.dps_stat, r.before[r.dps_stat] or 0,
			r.after[r.dps_stat] or 0, r.before.TotalEHP or 0, r.after.TotalEHP or 0, r.evals, r.eval_ms or 0, r.seconds,
			r.timed_out and " (time limit)" or ""))
	end
	local weights = { { stat = "dps", weight = 1 }, { stat = "TotalEHP", weight = 1 } }

	local imp = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds })
	assert(imp.ok, imp.error)
	local r = imp.result
	show(r, "improve")
	assert(r.objective >= r.objective_before, "improve made it worse")
	assert(r.attributes_met, "attribute requirements not met")
	-- the build is restored after a run
	local again = handle({ cmd = "load", code = code }) -- cached in the app; here: same output
	assert(math.abs((again.build.base.CombinedDPS or 0) - (before.CombinedDPS or 0)) < 1e-6, "build not restored")
	checkCode(r, "improve")
	local imp0 = r

	-- refunds capped at 3 (the improve above moves many more), the gold per refund reported, and the
	-- added nodes as steps from the kept ones, the last step the result's score
	assert(handle({ cmd = "load", code = code }).ok)
	local capped = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds,
		max_refunds = 3, refund_min_pct = 0.5, steps = true })
	assert(capped.ok, capped.error)
	r = capped.result
	show(r, "improve, at most 3 refunds")
	assert(#imp0.removed > 3, "the uncapped run was expected to refund more than 3")
	assert(#r.removed <= 3 and r.refunds == #r.removed, "refund cap not kept: " .. #r.removed)
	assert(r.gold_per_refund and r.refund_gold == r.gold_per_refund * r.refunds, "refund gold")
	assert(math.abs(r.objective - r.objective_search) < 1e-6, "refund penalty differs between search and recalculation")
	if #r.added > 0 then
		assert(r.steps and #r.steps > 0, "no steps: " .. tostring(r.steps_error))
		local n = 0
		for _, st in ipairs(r.steps) do n = n + #st.nodes end
		assert(n == #r.added, "steps hold " .. n .. " nodes, " .. #r.added .. " added")
		assert(math.abs(r.steps[#r.steps].score - r.objective_search) < 1e-6, "last step's score isn't the result's")
	end
	checkCode(r, "capped")

	-- keep_tree (Next points): nothing refunded, the extra points added in order
	assert(handle({ cmd = "load", code = code }).ok)
	local nx = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds,
		budget = imp0.current_points + 5, keep_tree = true, steps = true })
	assert(nx.ok, nx.error)
	r = nx.result
	show(r, "next 5 points")
	assert(#r.removed == 0 and r.keep_tree, "keep_tree refunded nodes")
	assert(r.steps and r.steps[#r.steps].points == r.points, "keep_tree steps don't end on the result's points")
	assert(r.steps_base and r.steps_base.points == r.current_points, "keep_tree steps_base isn't the kept tree")
	checkCode(r, "next points")

	-- the whole tree's order from the class start (a plan's breakpoints below its level); then its last
	-- step's leaf, marked avoid, stays in a keep_tree run and the budget is all spent
	assert(handle({ cmd = "load", code = code }).ok)
	local fs = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds,
		keep_tree = true, steps = true, from_start = true })
	assert(fs.ok, fs.error)
	r = fs.result
	show(r, "order from the class start")
	do
		local n = 0
		for _, st in ipairs(r.steps or { }) do n = n + #st.nodes end
		assert(#r.added == 0 and #r.removed == 0, "from_start changed the tree")
		assert(r.from_start and r.steps_base and r.steps_base.points == 0, "from_start steps_base")
		assert(n == #r.nodes, "from_start steps hold " .. n .. " nodes of " .. #r.nodes)
		assert(r.steps[#r.steps].points == r.points, "from_start steps don't end on the tree's points")
		-- its last step's leaf, marked avoid in a keep_tree run, stays
		local last = r.steps[#r.steps].nodes
		local leafId = last[#last]
		assert(handle({ cmd = "load", code = code }).ok)
		local av = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds,
			budget = imp0.current_points + 3, keep_tree = true, steps = true, avoid = { leafId } })
		assert(av.ok, av.error)
		assert(#av.result.removed == 0, "keep_tree refunded an avoided allocated node")
		local has = false
		for _, id in ipairs(av.result.nodes) do if id == leafId then has = true end end
		assert(has and av.result.points == imp0.current_points + 3, "avoided leaf dropped or points off: " .. av.result.points)
	end

	-- a scratch run's fresh tree in order from the class start (the Optimise card's From scratch)
	assert(handle({ cmd = "load", code = code }).ok)
	local ss = handle({ cmd = "optimise", mode = "scratch", weights = weights, attributes = true, max_seconds = seconds,
		budget = imp0.current_points, steps = true, from_start = true })
	assert(ss.ok, ss.error)
	r = ss.result
	show(r, "scratch in order from the class start")
	do
		local n = 0
		for _, st in ipairs(r.steps or { }) do n = n + #st.nodes end
		assert(r.from_start and r.steps_base and r.steps_base.points == 0, "scratch from_start steps_base")
		assert(r.steps and r.steps[#r.steps].points == r.points, "scratch steps don't end on the tree's points")
		assert(n == #r.nodes, "scratch steps hold " .. n .. " nodes of " .. #r.nodes)
	end

	-- a goal's "keep": DPS and EHP don't end below the build's (the plain improve above lets EHP drop)
	assert(handle({ cmd = "load", code = code }).ok)
	local kp = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, max_seconds = seconds,
		keep = { "dps", "TotalEHP" } })
	assert(kp.ok, kp.error)
	r = kp.result
	show(r, "improve, keep DPS and EHP")
	local nKeep = 0
	for _, f in ipairs(r.floors) do if f.keep then nKeep = nKeep + 1; assert(f.met, "kept " .. f.stat .. " fell: " .. tostring(f.after) .. " < " .. f.min) end end
	assert(nKeep == 2, "keep floors: " .. nKeep)
	assert(r.after.CombinedDPS >= r.before.CombinedDPS * (1 - 1e-9) and r.after.TotalEHP >= r.before.TotalEHP * (1 - 1e-9), "keep let a stat drop")
	checkCode(r, "keep")

	-- a heap over the memory stop ends the run with its best so far (1 MB: at the first poll)
	assert(handle({ cmd = "load", code = code }).ok)
	local ms = handle({ cmd = "optimise", mode = "improve", weights = weights, attributes = true, mem_stop_mb = 1 })
	assert(ms.ok, ms.error)
	assert(ms.result.memory_stopped and not ms.result.stopped, "memory stop not reported")
	show(ms.result, "memory stop")
	checkCode(ms.result, "memory stop")

	-- scratch: a required notable a few steps out, an avoided node next to the start
	assert(handle({ cmd = "load", code = code }).ok)
	local req, avoidId
	-- a notable 6–10 links from the start, not through other classes' starts or ascendancies
	local dist, queue, qi = { [t.start] = 0 }, { t.start }, 1
	while queue[qi] do
		local id = queue[qi]; qi = qi + 1
		for _, o in ipairs(adj[id] or { }) do
			local n = byId[o]
			if not dist[o] and n and not n.asc and n.t ~= "ClassStart" and not n.lock then
				dist[o] = dist[id] + 1
				queue[#queue + 1] = o
			end
		end
	end
	for _, n in ipairs(t.nodes) do
		if not req and n.t == "Notable" and dist[n.id] and dist[n.id] >= 6 and dist[n.id] <= 10 then req = n.id end
	end
	avoidId = adj[t.start][1]
	assert(req, "no notable found for the scratch test")
	local sc = handle({ cmd = "optimise", mode = "scratch", budget = 40, weights = weights, attributes = false,
		required = { req }, avoid = { avoidId }, max_seconds = seconds,
		floors = { { stat = "Life", min = before.Life } } })
	assert(sc.ok, sc.error)
	r = sc.result
	show(r, "scratch")
	local alloc = checkCode(r, "scratch")
	assert(alloc[req], "required node missing")
	assert(not alloc[avoidId], "avoided node allocated")
	assert(r.points <= 40, "scratch over budget")
	assert(r.floors[1] and r.floors[1].met, "life floor not met")

	-- skills: PoB's DPS per group as the main skill; a run with another group as main; restored
	assert(handle({ cmd = "load", code = code }).ok)
	local sk = handle({ cmd = "skills" })
	assert(sk.ok, sk.error)
	local names = { }
	for _, g in ipairs(sk.skills.list) do names[#names + 1] = string.format("%d %s %.0f", g.index, g.label, g.dps) end
	print("skills: main " .. sk.skills.main .. "; " .. table.concat(names, ", "))
	assert(#sk.skills.list >= 2, "expected two skill groups")
	assert(build.mainSocketGroup == sk.skills.main, "main skill not restored after listing")
	local other
	for _, g in ipairs(sk.skills.list) do if g.index ~= sk.skills.main and g.dps > 0 then other = g end end
	assert(other, "no second damage skill in the test build")
	local mainDps = calc and select(2, build.calcsTab:GetMiscCalculator()).CombinedDPS
	local alt = handle({ cmd = "optimise", mode = "improve", main_skill = other.index, weights = { { stat = "dps", weight = 1 } }, max_seconds = 20 })
	assert(alt.ok, alt.error)
	print(string.format("main skill %s: DPS %.0f → %.0f", alt.result.main_skill, alt.result.before.CombinedDPS, alt.result.after.CombinedDPS))
	assert(alt.result.main_skill == other.label, "result main skill " .. tostring(alt.result.main_skill))
	assert(math.abs(alt.result.before.CombinedDPS - other.dps) < 1e-6 * math.max(1, other.dps), "before DPS isn't the chosen skill's")
	assert(build.mainSocketGroup == sk.skills.main, "main skill not restored after optimise")
	assert(math.abs(select(2, build.calcsTab:GetMiscCalculator()).CombinedDPS - mainDps) < 1e-6 * math.max(1, mainDps), "build output not restored")
	local bad = handle({ cmd = "optimise", main_skill = 99, weights = { { stat = "dps", weight = 1 } } })
	assert(not bad.ok, "missing skill group accepted")

	-- errors: a required ascendancy node, a budget too small
	assert(handle({ cmd = "load", code = code }).ok)
	local ascNode
	for _, n in ipairs(t.nodes) do if n.asc and n.t ~= "AscendClassStart" then ascNode = n.id break end end
	local e1 = handle({ cmd = "optimise", mode = "scratch", budget = 40, weights = weights, required = { ascNode } })
	assert(not e1.ok and e1.error:find("ascendancy"), "ascendancy node accepted: " .. tostring(e1.error))
	local e2 = handle({ cmd = "optimise", mode = "scratch", budget = 1, weights = weights, required = { req } })
	assert(not e2.ok and e2.needed and e2.needed > 1, "small budget accepted: " .. tostring(e2.error))

	-- the game's Build Planner export: every allocated node as a PassiveSkills id, refunds named in
	-- the description, the player's skill gems as BaseItemTypes ids, the build left as it was
	assert(handle({ cmd = "load", code = code }).ok)
	local before = select(2, build.calcsTab:GetMiscCalculator()).CombinedDPS
	local pl = handle({ cmd = "planner", refund = { req }, description = "selftest" })
	assert(pl.ok, pl.error)
	local nAlloc = 0
	for id, node in pairs(build.spec.allocNodes) do
		if node.type ~= "ClassStart" and node.type ~= "AscendClassStart" then nAlloc = nAlloc + 1 end
	end
	assert(#pl.build.passives == nAlloc and pl.skipped == 0, string.format("planner passives %d of %d", #pl.build.passives, nAlloc))
	for _, p in ipairs(pl.build.passives) do assert(type(p.id) == "string" and p.id ~= "", "passive without an id") end
	assert(pl.build.description:find("selftest") and pl.build.description:find("Refund: "), "description")
	assert(pl.build.skills and #pl.build.skills >= 1, "no skills")
	for _, sk in ipairs(pl.build.skills) do assert(sk.id:find("^Metadata/Items/Gem"), "skill id " .. sk.id) end
	assert(select(2, build.calcsTab:GetMiscCalculator()).CombinedDPS == before, "planner changed the build")
	print(string.format("planner: %d passives, %d skills", #pl.build.passives, #pl.build.skills))
	-- a levelling order: the node's level range and "Level N · step K" in its hover text
	local one, oneSid
	for id, node in pairs(build.spec.allocNodes) do
		local sid = node.stringId or (build.spec.tree.nodes[id] and build.spec.tree.nodes[id].stringId)
		if node.type ~= "ClassStart" and node.type ~= "AscendClassStart" and sid then one, oneSid = node, sid break end
	end
	local plv = handle({ cmd = "planner", levels = { [tostring(one.id)] = 34 }, order = { [tostring(one.id)] = 6 } })
	assert(plv.ok, plv.error)
	local withRange = 0
	for _, p in ipairs(plv.build.passives) do
		if p.level_interval then
			withRange = withRange + 1
			assert(p.id == oneSid and p.level_interval[1] == 34 and p.level_interval[2] == 100, "level range")
			assert((p.additional_text or ""):find("^Level 34 · step 6"), "level note: " .. tostring(p.additional_text))
		end
	end
	assert(withRange == 1, "level ranges on " .. withRange .. " passives")
	print("tree selftest OK")
	return
end

if arg[1] == "--gems-selftest" then
	-- Gem advice (gems.lua) on a build (default the bench build in POB_TESTDATA_DIR): every number
	-- finite, candidates sorted and positive, the build unchanged after; the summary's passive list
	-- matches its count. A second argument = another build file, a third = its DPS skill label.
	selftest = true
	local dir = assert(arg[2], "--gems-selftest POB_TESTDATA_DIR [BUILD_FILE [DPS_SKILL]]")
	local f = assert(io.open(arg[3] or (dir .. "/bench_build.txt"), "rb")); local code = f:read("*a"); f:close()
	local l = handle({ cmd = "load", code = code, dps_skill = arg[4] }); assert(l.ok, l.error)
	assert(#l.build.passives == l.build.nodes, string.format("passives %d of %d", #l.build.passives, l.build.nodes))
	local dps = l.build.dps_stat
	local before = l.build.base[dps]
	local nGems = #build.skillsTab.socketGroupList[build.mainSocketGroup].gemList
	local g = handle({ cmd = "gems" })
	assert(g.ok, g.error)
	g = g.gems
	assert(math.abs(g.dps - before) <= 1e-6 * math.max(1, before), "base " .. g.dps .. " vs " .. before)
	for i, c in ipairs(g.candidates) do
		assert(((c.add_pct or c.replace_pct or -1) > 0 or (c.swap_pct or -1) > 0) and c.level >= 1, c.name)
		if i > 1 then assert((c.add_pct or c.replace_pct) <= (g.candidates[i - 1].add_pct or g.candidates[i - 1].replace_pct), "sorted") end
	end
	assert(#build.skillsTab.socketGroupList[build.mainSocketGroup].gemList == nGems, "gem list changed")
	assert(select(2, build.calcsTab:GetMiscCalculator())[dps] == before, "build changed")
	local again = handle({ cmd = "gems" }).gems
	assert(#again.candidates == #g.candidates and (#g.candidates == 0 or again.candidates[1].name == g.candidates[1].name), "not repeatable")
	print(string.format("gems: %s %s %.0f, %d supports tried in %.2f s, %d add DPS", g.skill, dps, g.dps, g.tried, g.seconds, #g.candidates))
	if g.active then print(string.format("  %s level %s%s, quality %s%s", g.active.name, g.active.level,
		g.active.level_to and string.format(" → %d: %+.1f%%", g.active.level_to, g.active.level_pct or 0) or "",
		g.active.quality, g.active.quality_pct and string.format(" → 20: %+.1f%%", g.active.quality_pct) or "")) end
	for _, s in ipairs(g.supports) do print(string.format("  has %s: worth %s", s.name, s.pct and string.format("%+.1f%%", s.pct) or "?")) end
	for i = 1, math.min(8, #g.candidates) do
		local c = g.candidates[i]
		print(string.format("  %s %s (level %d): %+.1f%%%s%s%s", c.replaces and ("for " .. c.replaces) or "add", c.name, c.level, c.add_pct or c.replace_pct, c.lineage and " lineage" or "",
			c.swap_pct and string.format(", for %s: %+.1f%%", g.weakest, c.swap_pct) or "", c.used_by and (" · in " .. c.used_by) or ""))
	end
	-- the planner notes the main skill's supports: on a build whose main skill is a socketed gem, the
	-- top candidate put in its group is noted with its worth (item-granted skills aren't in the file)
	local group = build.skillsTab.socketGroupList[build.mainSocketGroup]
	local top = g.candidates[1]
	if not group.source and top and top.add_pct then
		local gd
		for _, d in pairs(build.data.gems) do if d.name == top.name then gd = d break end end
		group.gemList[#group.gemList + 1] = { level = top.level, quality = 0, count = 1, enabled = true, enableGlobal1 = true, enableGlobal2 = true,
			gemId = gd.id, nameSpec = gd.name, skillId = gd.grantedEffectId, gemData = gd }
		build.buildFlag = true
		runCallback("OnFrame")
		calc, base = build.calcsTab:GetMiscCalculator()
		local pl = handle({ cmd = "planner" })
		assert(pl.ok, pl.error)
		local noted
		for _, sk in ipairs(pl.build.skills or { }) do
			for _, sup in ipairs(sk.support_skills or { }) do
				if type(sup) == "table" and sup.id == gd.gameId then noted = sup.additional_text end
			end
		end
		assert(noted and noted:find("^PoB: worth %+"), "support note: " .. tostring(noted))
		print("planner: " .. top.name .. ": " .. noted)
	end
	print("gems selftest OK")
	return
end

if arg[1] == "--find-selftest" then
	-- "Find best" on the bench build (src-tauri/pob/testdata/bench_build.txt): weights for the bow
	-- and the ring, the ring's resistance floors, refusals, the build unchanged after; then how well
	-- the weighted sum predicts PoB's worth of whole items: random 4-mod rares of the bow's top stats,
	-- predicted Σ weight × value vs the worth of the item calculated in full.
	selftest = true
	local dir = assert(arg[2], "--find-selftest POB_TESTDATA_DIR (src-tauri/pob/testdata)")
	local f = assert(io.open(dir .. "/bench_build.txt", "rb")); local code = f:read("*a"); f:close()
	local l = handle({ cmd = "load", code = code }); assert(l.ok, l.error)
	local before = l.build.base
	local w = { { stat = "dps", weight = 1 }, { stat = "TotalEHP", weight = 1 } }
	local bow = handle({ cmd = "find_best", slot = "Weapon 1", weights = w })
	assert(bow.ok, bow.error)
	local fb = bow.find
	assert(fb.category == "weapon.bow" and fb.base == "Obliterator Bow", fb.category .. " " .. fb.base)
	assert(#fb.mods >= 10 and fb.current > 0, "bow: " .. #fb.mods .. " mods, current " .. fb.current)
	assert(fb.mods[1].text:match("increased Physical Damage"), "bow's top stat: " .. fb.mods[1].text)
	for i = 2, #fb.mods do assert(fb.mods[i].worth <= fb.mods[i - 1].worth, "sorted by worth") end
	for _, m in ipairs(fb.mods) do assert(m.weight > 0 and math.abs(m.weight * m.value - m.worth) < 1e-6, m.text) end
	local ring = handle({ cmd = "find_best", slot = "Ring 1", weights = w })
	assert(ring.ok and ring.find.category == "accessory.ring", ring.error)
	local res = { }
	for _, fl in ipairs(ring.find.floors) do res[fl.stat] = fl.min end
	assert(res.FireResist == 25 and res.LightningResist == 28, "ring floors")
	local nofl = handle({ cmd = "find_best", slot = "Ring 1", weights = w, resistances = false })
	for _, fl in ipairs(nofl.find.floors) do assert(not fl.stat:match("Resist$"), "resistances off") end
	local helm = handle({ cmd = "find_best", slot = "Helmet", weights = w })
	assert(helm.ok and helm.find.current == 0 and not helm.find.replaces and #helm.find.mods > 0, "empty helmet slot")
	assert(not handle({ cmd = "find_best", slot = "Weapon 2", weights = w }).ok, "empty weapon slot refused")
	assert(not handle({ cmd = "find_best", slot = "Jewel 1", weights = w }).ok, "jewel refused")
	assert(not handle({ cmd = "find_best", slot = "Ring 1", weights = { } }).ok, "no weights refused")
	assert(not handle({ cmd = "find_best", slot = "Nope", weights = w }).ok, "unknown slot refused")
	local after = handle({ cmd = "load", code = code }).build.base
	for k, v in pairs(before) do assert(after[k] == v, "build changed: " .. k) end

	-- prediction check: 4 of the bow's 12 most worth explicit stats (one per text) at random rolls
	local top, seenText = { }, { }
	for _, m in ipairs(fb.mods) do
		if #top < 12 and not seenText[m.text] and m.section == "explicit" then seenText[m.text] = true; top[#top + 1] = m end
	end
	math.randomseed(7)
	local blank = calc({ repSlotName = "Weapon 1", repItem = new("Item"):Item("Rarity: RARE\nStat Tester\nObliterator Bow") })
	local ratios = { }
	for _ = 1, 30 do
		local pool = { }
		for i = 1, #top do pool[i] = top[i] end
		local lines, predicted = { }, 0
		for _ = 1, 4 do
			local m = table.remove(pool, math.random(#pool))
			local v = math.max(1, math.floor(m.min + (m.max - m.min) * math.random() + 0.5))
			local line = m.line:gsub(tostring(m.value), tostring(v))
			lines[#lines + 1] = line
			predicted = predicted + m.weight * v
		end
		local item = new("Item"):Item("Rarity: RARE\nStat Tester\nObliterator Bow\n" .. table.concat(lines, "\n"))
		local out = calc({ repSlotName = "Weapon 1", repItem = item })
		local actual = 0
		for _, s in ipairs({ fb.dps_stat, "TotalEHP" }) do
			actual = actual + 100 * math.log(math.max((num(out[s]) or 0) / math.max(num(blank[s]) or 0, 1e-9), 0.01))
		end
		ratios[#ratios + 1] = predicted / actual
	end
	table.sort(ratios)
	print(string.format("find selftest: bow %d stats (%d tried, %d ms), ring floors fire %d / lightning %d; 4-mod bows, weighted sum ÷ worth in full: min %.2f, median %.2f, max %.2f",
		#fb.mods, fb.tested, fb.ms, res.FireResist, res.LightningResist, ratios[1], ratios[15], ratios[30]))
	print("find selftest OK")
	return
end

-- Request loop.
send({ ok = true, ready = true })
for reqLine in io.stdin:lines() do
	local req = json.decode(reqLine)
	if type(req) ~= "table" then
		send({ ok = false, error = "malformed request" })
	elseif req.cmd == "quit" then
		break
	elseif req.cmd == "stop" then
		-- arrived after an optimise had already ended: nothing to stop, and no response (the app
		-- reads one response per request)
	else
		local ok, res = pcall(handle, req)
		send(ok and res or { ok = false, error = "PoB: " .. tostring(res) })
	end
end
