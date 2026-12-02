-- Planned characters for the sidecar (loaded by sidecar.lua):
--   "set_level"  the loaded build at another character level, skill gems re-levelled to it
--   "equip"      an item (PoB / game item text, or a trade fetch item) into one slot; "unequip"
--   "archetypes" the gear templates below
--   "template"   a new build from a template: class, ascendancy, level, gear and skills
-- Each returns the new build's code and loads it (so the sidecar's build is that code).
--
-- Templates read PoB's own tables (the game's data): bases from data.itemBases (`req.level`), mods
-- from data.itemMods.Item (`level`, spawn tags `weightKey` / `weightVal`, which say only where a mod
-- can roll: the weights themselves are placeholders), gem levels from each gem's
-- `levels[n].levelRequirement`. What a template assumes, and says so in its notes: the mod list per
-- slot, the tier (the best the item level allows, or two below it), every value at its range's
-- midpoint, quality 0, no flasks / charms / jewels / ascendancy points, supports at every level.

local ctx = ...
local num, load = ctx.num, ctx.load

local M = { }

local MAX_GEM_LEVEL = 20 -- uncut gems; above it needs corruption or "+levels"

-- The highest gem level a character of `level` can use (levelRequirement ≤ level), ≤ 20.
local function gemLevelFor(levels, level)
	local best = 1
	for n = 1, math.min(#levels, MAX_GEM_LEVEL) do
		if (levels[n].levelRequirement or 0) <= level then best = n end
	end
	return best
end

-- Every skill gem at the level the character can use: gems above 20 stay (corrupted or levelled
-- on purpose) unless the character can't reach 20. Gems with one level (most supports) stay at 1.
local function regem(level)
	local changed = 0
	for _, group in ipairs(build.skillsTab.socketGroupList) do
		for _, gem in ipairs(group.gemList or { }) do
			local ge = gem.gemData and gem.gemData.grantedEffect
			local levels = ge and ge.levels
			if levels and #levels > 1 then
				local want = gemLevelFor(levels, level)
				if not (gem.level > MAX_GEM_LEVEL and want == MAX_GEM_LEVEL) and gem.level ~= want then
					gem.level = want
					changed = changed + 1
				end
			end
		end
		build.skillsTab:ProcessSocketGroup(group)
	end
	return changed
end

local function setLevel(level)
	build.controls.characterLevel:SetText(tostring(level), true)
end

-- The current build as a code, then loaded from that code (so what PoB holds is exactly it).
local function finish(extra)
	build.buildFlag = true
	runCallback("OnFrame")
	local code = pobBuildCode()
	local r = load(code)
	if not r.ok then return r end
	r.code = code
	for k, v in pairs(extra or { }) do r[k] = v end
	return r
end

function M.setLevel(req)
	local level = math.floor(tonumber(req.level) or 0)
	if level < 1 or level > 100 then return { ok = false, error = "level must be 1–100" } end
	setLevel(level)
	local changed = req.regem == false and 0 or regem(level)
	return finish({ regemmed = changed })
end

---------------------------------------------------------------------------------------------
-- Items into slots

local SLOTS = { ["Weapon 1"] = true, ["Weapon 2"] = true, ["Helmet"] = true, ["Body Armour"] = true, ["Gloves"] = true,
	["Boots"] = true, ["Amulet"] = true, ["Ring 1"] = true, ["Ring 2"] = true, ["Belt"] = true,
	["Weapon 1 Swap"] = true, ["Weapon 2 Swap"] = true }

local function putIn(slotName, item)
	local tab = build.itemsTab
	local slot = tab.slots[slotName]
	if not slot then return "no slot " .. slotName end
	if not tab:IsItemValidForSlot(item, slotName) then return (item.name or "the item") .. " doesn't go in " .. slotName end
	local old = tab.items[slot.selItemId]
	tab:AddItem(item, true)
	slot:SetSelItemId(item.id)
	if old then
		local still = false
		for name, s in pairs(tab.slots) do if name ~= slotName and s.selItemId == old.id then still = true end end
		if not still then tab:DeleteItem(old, true) end
	end
	tab:PopulateSlots()
	return nil
end

function M.equip(req)
	if not SLOTS[req.slot or ""] then return { ok = false, error = "can't put items in " .. tostring(req.slot) } end
	local text = req.text
	if req.trade then text = tradeItemToText(req.trade) end
	if type(text) ~= "string" or text:match("^%s*$") then return { ok = false, error = "no item text" } end
	local ok, item = pcall(function() return new("Item"):Item(text) end)
	if not ok or not item or not item.base then return { ok = false, error = "PoB can't read this item (or doesn't know its base type)" } end
	local err = putIn(req.slot, item)
	if err then return { ok = false, error = err } end
	return finish({ item = item.name, text = text })
end

function M.unequip(req)
	local tab = build.itemsTab
	local slot = tab.slots[req.slot or ""]
	if not slot then return { ok = false, error = "no slot " .. tostring(req.slot) } end
	local old = tab.items[slot.selItemId]
	slot:SetSelItemId(0)
	if old then tab:DeleteItem(old, true) end
	tab:PopulateSlots()
	return finish()
end

---------------------------------------------------------------------------------------------
-- Gear templates

local RES = { f = "FireResistance", c = "ColdResistance", l = "LightningResistance" }
local ATTR = { Str = "Strength", Dex = "Dexterity", Int = "Intelligence" }

-- Defence-type prefixes per armour subType: flat (local), % (local), as PoB's mod groups name them.
local DEFENCE = {
	["Armour"] = { "LocalPhysicalDamageReductionRating", "LocalPhysicalDamageReductionRatingPercent" },
	["Evasion"] = { "LocalEvasionRating", "LocalEvasionRatingIncreasePercent" },
	["Energy Shield"] = { "LocalEnergyShield", "LocalEnergyShieldPercent" },
	["Armour/Evasion"] = { "LocalBaseArmourAndEvasionRating", "LocalArmourAndEvasion" },
	["Evasion/Energy Shield"] = { "LocalBaseEvasionRatingAndEnergyShield", "LocalEvasionAndEnergyShield" },
	["Armour/Energy Shield"] = { "LocalBaseArmourAndEnergyShield", "LocalArmourAndEnergyShield" },
}

-- Resistances per slot: each element on four or five pieces.
local SLOT_RES = { ["Helmet"] = { "l", "c" }, ["Body Armour"] = { "f", "c" }, ["Gloves"] = { "f", "l" }, ["Boots"] = { "c", "l" },
	["Ring 1"] = { "f", "l" }, ["Ring 2"] = { "c", "f" }, ["Amulet"] = { "l" }, ["Belt"] = { "f", "c" } }

local function res(slot)
	local out = { }
	for _, e in ipairs(SLOT_RES[slot]) do out[#out + 1] = RES[e] end
	return out
end
local function join(...)
	local out = { }
	for _, t in ipairs({ ... }) do for _, v in ipairs(t) do out[#out + 1] = v end end
	return out
end

-- The six non-weapon armour / jewellery slots for an archetype: defence subType, main attribute,
-- extra jewellery prefixes (flat damage for attackers, mana / ES for casters).
local function gearSlots(a)
	local d = DEFENCE[a.defence]
	local attr = ATTR[a.attr]
	return {
		{ slot = "Helmet", type = "Helmet", subType = a.defence, mods = join({ d[1], d[2], "IncreasedLife" }, res("Helmet"), { attr }) },
		{ slot = "Body Armour", type = "Body Armour", subType = a.defence, mods = join({ d[1], d[2], "IncreasedLife" }, res("Body Armour"), { attr }) },
		{ slot = "Gloves", type = "Gloves", subType = a.defence, mods = join({ d[1], d[2], "IncreasedLife" }, res("Gloves"), { attr }) },
		{ slot = "Boots", type = "Boots", subType = a.defence, mods = join({ d[1], "IncreasedLife", "MovementVelocity" }, res("Boots"), { attr }) },
		{ slot = "Amulet", type = "Amulet", bases = a.amulet, mods = join({ "IncreasedLife", a.amuletPrefix, a.amuletSuffix }, res("Amulet"), { attr }) },
		{ slot = "Ring 1", type = "Ring", bases = a.rings, mods = join({ "IncreasedLife" }, a.jewelPrefix, res("Ring 1"), { attr }) },
		{ slot = "Ring 2", type = "Ring", bases = a.rings, mods = join({ "IncreasedLife" }, a.jewelPrefix, res("Ring 2"), { attr }) },
		{ slot = "Belt", type = "Belt", bases = { "Rawhide Belt" }, mods = join({ "IncreasedLife", "PhysicalDamageReductionRating" }, res("Belt"), { "Strength" }) },
	}
end

local CASTER_RINGS = { "Prismatic Ring", "Sapphire Ring", "Ruby Ring", "Lazuli Ring" }
local ATTACK_RINGS = { "Prismatic Ring", "Emerald Ring", "Ruby Ring", "Iron Ring" }

-- Archetypes: weapon type(s) + defence + skill and supports. Code, added one at a time; mod groups
-- are PoB's (Data/ModItem.lua `group`), a group that can't roll on the chosen base is left out.
M.ARCHETYPES = {
	{
		id = "spark-wand-es", name = "Spark: wand + focus, energy shield", class = "Sorceress", ascendancy = "Stormweaver",
		defence = "Energy Shield", attr = "Int", rings = CASTER_RINGS, jewelPrefix = { "IncreasedMana" },
		amulet = { "Lapis Amulet", "Azure Amulet" }, amuletPrefix = "SpellDamage", amuletSuffix = "GlobalIncreaseSpellSkillGemLevel",
		weapons = {
			{ slot = "Weapon 1", type = "Wand", mods = { "WeaponSpellDamage", "LightningDamageWeaponPrefix", "DamageGainedAsLightning",
				"IncreasedCastSpeed", "SpellCriticalStrikeChance", "GlobalIncreaseLightningSpellSkillGemLevelWeapon" } },
			{ slot = "Weapon 2", type = "Focus", mods = { "LocalEnergyShield", "WeaponSpellDamage", "LightningDamageWeaponPrefix", "IncreasedCastSpeed", "SpellCriticalStrikeChance", "GlobalIncreaseSpellSkillGemLevel" } },
		},
		skills = { { "Spark", { "Lightning Penetration", "Controlled Destruction", "Pierce I" } } },
	},
	{
		id = "fireball-staff-es", name = "Fireball: staff, energy shield", class = "Witch", ascendancy = "Infernalist",
		defence = "Energy Shield", attr = "Int", rings = CASTER_RINGS, jewelPrefix = { "IncreasedMana" },
		amulet = { "Lapis Amulet", "Azure Amulet" }, amuletPrefix = "SpellDamage", amuletSuffix = "GlobalIncreaseSpellSkillGemLevel",
		weapons = {
			{ slot = "Weapon 1", type = "Staff", subType = false, mods = { "WeaponSpellDamage", "FireDamageWeaponPrefix", "DamageGainedAsFire",
				"IncreasedCastSpeed", "SpellCriticalStrikeChance", "GlobalIncreaseFireSpellSkillGemLevelWeapon" } },
		},
		skills = { { "Fireball", { "Fire Penetration I", "Controlled Destruction", "Ignite I" } } },
	},
	{
		id = "lightning-arrow-bow-ev", name = "Lightning Arrow: bow + quiver, evasion", class = "Ranger", ascendancy = "Deadeye",
		defence = "Evasion", attr = "Dex", rings = ATTACK_RINGS,
		amulet = { "Jade Amulet", "Crimson Amulet" }, amuletPrefix = "IncreasedAccuracy", amuletSuffix = "GlobalIncreaseProjectileSkillGemLevel",
		jewelPrefix = { "LightningDamage" },
		weapons = {
			{ slot = "Weapon 1", type = "Bow", mods = { "LocalPhysicalDamagePercent", "LocalPhysicalDamage", "LocalLightningDamage",
				"LocalIncreasedAttackSpeed", "LocalBaseCriticalStrikeChance", "GlobalIncreaseProjectileSkillGemLevelWeapon" } },
			{ slot = "Weapon 2", type = "Quiver", mods = { "LightningDamage", "DamageWithBowSkills", "PhysicalDamage", "IncreasedAttackSpeed", "AttackCriticalStrikeChance", "GlobalIncreaseProjectileSkillGemLevel" } },
		},
		skills = { { "Lightning Arrow", { "Lightning Penetration", "Heightened Accuracy I", "Pierce I" } } },
	},
	{
		id = "falling-thunder-staff-ev", name = "Falling Thunder: quarterstaff, evasion / ES", class = "Monk", ascendancy = "Invoker",
		defence = "Evasion/Energy Shield", attr = "Dex", rings = ATTACK_RINGS,
		amulet = { "Jade Amulet", "Crimson Amulet" }, amuletPrefix = "IncreasedAccuracy", amuletSuffix = "GlobalIncreaseMeleeSkillGemLevel",
		jewelPrefix = { "LightningDamage" },
		weapons = {
			{ slot = "Weapon 1", type = "Staff", subType = "Warstaff", mods = { "LocalPhysicalDamagePercent", "LocalPhysicalDamage", "LocalLightningDamage",
				"LocalIncreasedAttackSpeed", "LocalBaseCriticalStrikeChance", "GlobalIncreaseMeleeSkillGemLevelWeapon" } },
		},
		skills = { { "Falling Thunder", { "Lightning Penetration", "Concentrated Area", "Rapid Attacks I" } } },
	},
	{
		id = "boneshatter-mace-ar", name = "Boneshatter: two-hand mace, armour", class = "Warrior", ascendancy = "Titan",
		defence = "Armour", attr = "Str", rings = ATTACK_RINGS,
		amulet = { "Amber Amulet", "Crimson Amulet" }, amuletPrefix = "IncreasedAccuracy", amuletSuffix = "GlobalIncreaseMeleeSkillGemLevel",
		jewelPrefix = { "PhysicalDamage" },
		weapons = {
			{ slot = "Weapon 1", type = "Two Hand Mace", mods = { "LocalPhysicalDamagePercent", "LocalPhysicalDamage", "LocalIncreasedPhysicalDamagePercentAndAccuracyRating",
				"LocalIncreasedAttackSpeed", "LocalBaseCriticalStrikeChance", "GlobalIncreaseMeleeSkillGemLevelWeapon" } },
		},
		skills = { { "Boneshatter", { "Brutality I", "Heavy Swing", "Rage I" } } },
	},
}

local function archetype(id)
	for _, a in ipairs(M.ARCHETYPES) do if a.id == id then return a end end
end

-- Whether a mod can roll on a base with these tags (the first of its weight keys the base has).
local function spawns(mod, tags)
	for i, k in ipairs(mod.weightKey or { }) do
		if tags[k] then return (mod.weightVal[i] or 0) > 0 end
	end
	return false
end

-- Mods by group, highest level first (built once).
local byGroup
local function modsOf(group)
	if not byGroup then
		byGroup = { }
		for id, mod in pairs(data.itemMods.Item) do
			if mod.group and (mod.type == "Prefix" or mod.type == "Suffix") then
				local list = byGroup[mod.group] or { }
				list[#list + 1] = { id = id, mod = mod }
				byGroup[mod.group] = list
			end
		end
		for _, list in pairs(byGroup) do
			table.sort(list, function(a, b) return (a.mod.level or 0) > (b.mod.level or 0) or ((a.mod.level or 0) == (b.mod.level or 0) and a.id < b.id) end)
		end
	end
	return byGroup[group] or { }
end

-- The mod of `group` for this base and item level: the best tier the level allows, `drop` tiers
-- lower (never below the lowest).
local function pickMod(group, tags, ilvl, drop)
	local fits = { }
	for _, e in ipairs(modsOf(group)) do
		if (e.mod.level or 1) <= ilvl and spawns(e.mod, tags) then fits[#fits + 1] = e end
	end
	if #fits == 0 then return nil end
	return fits[math.min(1 + drop, #fits)]
end

-- "(a-b)" ranges at their midpoint.
local function midpoint(line)
	return (line:gsub("%((%-?[%d%.]+)%-(%-?[%d%.]+)%)", function(a, b)
		local m = (tonumber(a) + tonumber(b)) / 2
		if a:find("%.") or b:find("%.") then return string.format("%.1f", m) end
		return tostring(math.floor(m + 0.5))
	end))
end

local function reqLevel(base) return (base.req and base.req.level) or 1 end

-- The base for a slot: from the listed names, the first the level allows; else the base of the type
-- (and subType) with the highest level requirement the level allows, preferring the one most of
-- the slot's mods can roll on.
local function pickBase(s, level)
	if s.bases then
		for _, name in ipairs(s.bases) do
			local b = data.itemBases[name]
			if b and reqLevel(b) <= level then return name, b end
		end
	end
	local best, bestName, bestKey
	for name, b in pairs(data.itemBases) do
		local sub = b.subType
		if b.type == s.type and not b.hidden and reqLevel(b) <= level
			and (s.subType == nil or (s.subType == false and sub == nil) or sub == s.subType) then
			local rolls = 0
			for _, g in ipairs(s.mods) do if pickMod(g, b.tags or { }, level, 0) then rolls = rolls + 1 end end
			local key = { rolls, reqLevel(b), name }
			if not bestKey or key[1] > bestKey[1] or (key[1] == bestKey[1] and (key[2] > bestKey[2] or (key[2] == bestKey[2] and key[3] < bestKey[3]))) then
				best, bestName, bestKey = b, name, key
			end
		end
	end
	return bestName, best
end

-- A template item's PoB text: rarity, name, base, item level, implicits and mods at midpoints.
-- Returns the text and notes (mods that can't roll on the base, slots without room).
local function templateItem(s, level, mode)
	local name, base = pickBase(s, level)
	if not base then return nil, { s.slot .. ": no " .. (s.subType and (s.subType .. " ") or "") .. s.type .. " base at level " .. level } end
	local notes, lines = { }, { }
	local implicits = { }
	if base.implicit then
		for l in base.implicit:gmatch("[^\n]+") do
			if not l:match("^{variant") then implicits[#implicits + 1] = midpoint(l) end
		end
	end
	if mode ~= "bare" then
		local drop = mode == "rare-2" and 2 or 0
		local prefixes, suffixes = 0, 0
		for _, g in ipairs(s.mods) do
			local e = pickMod(g, base.tags or { }, level, drop)
			if not e then
				notes[#notes + 1] = s.slot .. ": " .. g .. " can't roll on " .. name
			elseif (e.mod.type == "Prefix" and prefixes >= 3) or (e.mod.type == "Suffix" and suffixes >= 3) then
				notes[#notes + 1] = s.slot .. ": no " .. e.mod.type:lower() .. " left for " .. g
			else
				if e.mod.type == "Prefix" then prefixes = prefixes + 1 else suffixes = suffixes + 1 end
				for _, l in ipairs(e.mod) do lines[#lines + 1] = midpoint(l) end
			end
		end
	end
	local out = { "Rarity: " .. (mode == "bare" and "NORMAL" or "RARE") }
	if mode ~= "bare" then out[#out + 1] = "Template " .. s.slot end
	out[#out + 1] = name
	out[#out + 1] = "Item Level: " .. level
	out[#out + 1] = "Quality: 0"
	out[#out + 1] = "Implicits: " .. #implicits
	for _, l in ipairs(implicits) do out[#out + 1] = l end
	for _, l in ipairs(lines) do out[#out + 1] = l end
	return table.concat(out, "\n"), notes, name
end

local function findClass(tree, className, ascName)
	for id, c in pairs(tree.classes) do
		if c.name == className then
			if not ascName or ascName == "" or ascName == "None" then return id, 0 end
			for aid, a in pairs(c.classes) do
				if a.name == ascName then return id, aid end
			end
			return nil, nil, "no ascendancy " .. ascName .. " for " .. className
		end
	end
	return nil, nil, "no class " .. tostring(className)
end

function M.archetypes()
	local list = { }
	for _, a in ipairs(M.ARCHETYPES) do
		local skills = { }
		for _, sk in ipairs(a.skills) do skills[#skills + 1] = sk[1] .. (#sk[2] > 0 and (" + " .. table.concat(sk[2], ", ")) or "") end
		local weapons = { }
		for _, w in ipairs(a.weapons) do weapons[#weapons + 1] = (w.subType and w.subType ~= false) and w.subType or w.type end
		list[#list + 1] = { id = a.id, name = a.name, class = a.class, ascendancy = a.ascendancy, defence = a.defence,
			attr = a.attr, weapons = weapons, skills = skills }
	end
	local classes = { }
	for _, c in pairs(build.spec.tree.classes) do
		local asc = { }
		for aid, a in pairs(c.classes) do if aid ~= 0 then asc[#asc + 1] = a.name end end
		table.sort(asc)
		classes[#classes + 1] = { name = c.name, ascendancies = asc }
	end
	table.sort(classes, function(a, b) return a.name < b.name end)
	return { ok = true, archetypes = list, classes = classes,
		modes = { { id = "rare-2", label = "Rares, two tiers below the best for the level" },
			{ id = "rare", label = "Rares, the best tier for the level" }, { id = "bare", label = "Bare bases (no mods)" } } }
end

-- A new build from an archetype. req: {archetype, class?, ascendancy?, level, mods: "rare-2" | "rare" | "bare"}.
function M.template(req)
	local a = archetype(req.archetype or "")
	if not a then return { ok = false, error = "no template " .. tostring(req.archetype) } end
	local level = math.floor(tonumber(req.level) or 0)
	if level < 1 or level > 100 then return { ok = false, error = "level must be 1–100" } end
	local mode = req.mods or "rare-2"
	if mode ~= "rare" and mode ~= "rare-2" and mode ~= "bare" then return { ok = false, error = "unknown mods " .. tostring(mode) } end
	newBuild()
	runCallback("OnFrame")
	local sp = build.spec
	local cid, aid, err = findClass(sp.tree, req.class or a.class, req.ascendancy == nil and a.ascendancy or req.ascendancy)
	if not cid then return { ok = false, error = err } end
	sp:SelectClass(cid)
	sp:SelectAscendClass(aid)
	setLevel(level)
	local notes, items = { }, { }
	local slots = { }
	for _, w in ipairs(a.weapons) do slots[#slots + 1] = w end
	for _, s in ipairs(gearSlots(a)) do slots[#slots + 1] = s end
	for _, s in ipairs(slots) do
		local text, n, baseName = templateItem(s, level, mode)
		for _, x in ipairs(n) do notes[#notes + 1] = x end
		if text then
			local item = new("Item"):Item(text)
			if not item.base then
				notes[#notes + 1] = s.slot .. ": PoB couldn't read " .. tostring(baseName)
			else
				local e = putIn(s.slot, item)
				if e then notes[#notes + 1] = e else items[#items + 1] = { slot = s.slot, base = baseName } end
			end
		end
	end
	for _, sk in ipairs(a.skills) do
		local lines = { sk[1] .. " 1/0  1" }
		for _, sup in ipairs(sk[2]) do lines[#lines + 1] = sup .. " 1/0  1" end
		build.skillsTab:PasteSocketGroup(table.concat(lines, "\n"))
		runCallback("OnFrame")
	end
	local found = { }
	for _, g in ipairs(build.skillsTab.socketGroupList) do
		for _, gem in ipairs(g.gemList or { }) do if gem.gemData then found[gem.gemData.name] = true end end
	end
	for _, sk in ipairs(a.skills) do
		for _, n in ipairs({ sk[1], unpack(sk[2]) }) do
			if not found[n] then notes[#notes + 1] = "PoB has no gem " .. n end
		end
	end
	build.mainSocketGroup = 1
	regem(level)
	return finish({ notes = notes, items = items })
end

return M
