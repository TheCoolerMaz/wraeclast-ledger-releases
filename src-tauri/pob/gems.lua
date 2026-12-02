-- Gem advice for the DPS skill (the loaded build's main socket group): what each of its supports is
-- worth, which support gems PoB has that would add the most, and what the skill gem's next level and
-- 20% quality give. The method is PoB's own gem list sort by DPS (Classes/GemSelectControl.lua:
-- CalcOutputWithThisGem / UpdateSortCache, MIT, see THIRD_PARTY.md): a gem instance is put into the
-- group's gem list (or a gem's data swapped), the misc calculator run, and the list put back.
--
-- Candidates (as PoB's list with "match character level"): support gems not granted by items or the
-- tree, not legacy, whose first level the character's level allows, that can support one of the
-- group's active skills (calcLib.canGrantedEffectSupportActiveSkill), not already in the group. Each
-- is tried added (as if a socket were free; PoB doesn't model a gem's support sockets) and, for the
-- best `swaps` of them, in place of the group's weakest support. DPS only (EHP isn't scored: PoB's
-- gem sort skips it too); support costs (mana, Spirit) count only as far as PoB's DPS counts them.
--
-- Request: {cmd:"gems", swaps?: number (default 12)}
-- Response: {ok, gems:{skill, group, dps_stat, dps, active?:{name, level, quality, level_to?,
--   level_pct?, quality_pct?}, supports:[{name, level, pct, disabled?}], weakest?, candidates:[{name,
--   level, add_pct? | replaces + replace_pct?, swap_pct?, used_by?, lineage?}], tried, seconds}}
-- A group holds one support per gem family (PoB's `gemFamily`): a candidate whose family the group
-- has (a higher tier, say) is tried in that support's place (`replaces`); per family only the best
-- tier is listed.
return function(ctx)
	local num, obj = ctx.num, ctx.obj
	local M = { }

	local function pct(a, b)
		a, b = num(a) or 0, num(b) or 0
		if b == 0 then return nil end
		return (a / b - 1) * 100
	end

	-- The highest level of a gem the character's level allows (PoB's ProcessGemLevel,
	-- "characterLevel"); nil when even level 1 needs more.
	local function usableLevel(gd)
		local levels = gd.grantedEffect and gd.grantedEffect.levels
		if not levels or not levels[1] then return nil end
		local top = gd.naturalMaxLevel or #levels
		if not levels[top] then top = #levels end
		local cl = build.characterLevel or 1
		for l = top, 1, -1 do
			if (levels[l].levelRequirement or 1) <= cl then return l end
		end
		return nil
	end

	local function gemName(gem)
		local eff = gem.gemData and gem.gemData.grantedEffect
		return gem.nameSpec or (eff and eff.name) or "?"
	end

	-- PoB's own gem sort's fast-calc options (GemSelectControl.lua, UpdateSortCache): between calls
	-- only the group's gems change, so the misc calculator carries the tree, the items and the gem
	-- requirements over from its previous run and skips EHP (6-38% faster on 3 builds, the same
	-- rows). `fast` is set per request: its first run carries nothing over, so the
	-- calculator's kept environment starts from the build as it is now.
	local fast
	local function fastOptions(dps, carry)
		return { nodeAlloc = carry, requirementsItems = carry, requirementsGems = carry, skipEHP = true, fullDPSOnly = dps == "FullDPS" }
	end

	-- the build's DPS with the group's gem list as it is now (the caller has changed it)
	local function dpsNow(calc, dps)
		local out = calc(nil, dps == "FullDPS", fast)
		return num(out[dps]) or 0
	end

	-- What each enabled support of `group` is worth: the DPS change from switching it off, in % of
	-- the DPS without it (what refunding it alone would cost, as the planner notes on passives say).
	function M.supportWorth(group, calc, dps, base)
		local list = { }
		for _, gem in ipairs(group.gemList or { }) do
			local eff = gem.gemData and gem.gemData.grantedEffect
			if eff and eff.support then
				local e = { gem = gem, name = gemName(gem), level = gem.level, disabled = gem.enabled == false or nil }
				if gem.enabled ~= false then
					gem.enabled = false
					local ok, without = pcall(dpsNow, calc, dps)
					gem.enabled = true
					if ok then e.pct = pct(base, without) end
				end
				list[#list + 1] = e
			end
		end
		return list
	end

	function M.gems(req)
		local t0 = os.clock()
		local calc = ctx.calculator()
		local dps = ctx.dpsStat()
		local group = build.skillsTab.socketGroupList[build.mainSocketGroup]
		if not group or not group.gemList or #group.gemList == 0 then return { ok = false, error = "the build has no main skill" } end
		fast = fastOptions(dps, false)
		local base = dpsNow(calc, dps)
		fast = fastOptions(dps, true)
		if base <= 0 then return { ok = false, error = "the main skill has no DPS in PoB: pick a DPS skill" } end
		local out = obj({ skill = ctx.groupLabel(group), group = build.mainSocketGroup, dps_stat = dps, dps = base })

		-- the active skill gem: its next usable level and 20% quality (not for a skill an item grants:
		-- its level is the item's)
		for _, gem in ipairs(group.source and { } or group.gemList) do
			local gd = gem.gemData
			if gem.enabled ~= false and gd and gd.grantedEffect and not gd.grantedEffect.support then
				local a = obj({ name = gemName(gem), level = gem.level, quality = gem.quality or 0 })
				local top = usableLevel(gd)
				if top and top > (gem.level or 1) then
					local old = gem.level
					gem.level = top
					local ok, v = pcall(dpsNow, calc, dps)
					gem.level = old
					if ok then a.level_to, a.level_pct = top, pct(v, base) end
				end
				if (gem.quality or 0) < 20 then
					local old = gem.quality
					gem.quality = 20
					local ok, v = pcall(dpsNow, calc, dps)
					gem.quality = old
					if ok then a.quality_pct = pct(v, base) end
				end
				out.active = a
				break
			end
		end

		-- the group's supports, weakest first among the enabled ones
		local current = M.supportWorth(group, calc, dps, base)
		local weakest
		local supports = { }
		local inGroup = { }
		for _, e in ipairs(current) do
			inGroup[e.gem.gemData.id or e.name] = true
			supports[#supports + 1] = obj({ name = e.name, level = e.level, pct = e.pct, disabled = e.disabled })
			if not e.disabled and e.pct and (not weakest or e.pct < weakest.pct) then weakest = e end
		end
		table.sort(supports, function(a, b) return (a.pct or -1e9) > (b.pct or -1e9) end)
		out.supports = supports
		out.weakest = weakest and weakest.name or nil

		-- supports used by other enabled groups (shown, not excluded)
		local usedBy = { }
		for i, g in ipairs(build.skillsTab.socketGroupList) do
			if i ~= build.mainSocketGroup and g.enabled ~= false then
				for _, gem in ipairs(g.gemList or { }) do
					local gd = gem.gemData
					if gd and gd.grantedEffect and gd.grantedEffect.support and gem.enabled ~= false then
						usedBy[gd.id] = usedBy[gd.id] or ctx.groupLabel(g)
					end
				end
			end
		end

		-- a group holds one support per gem family (Bleed I / II / III, …): a candidate of a family the
		-- group has is tried in that gem's place, the rest added
		local family = function(gd) return gd.gemFamily or gd.name end
		local held = { }
		for _, e in ipairs(current) do
			if not e.disabled then held[family(e.gem.gemData)] = e end
		end
		local skills = group.displaySkillList or { }
		local cands = { }
		for id, gd in pairs(build.data.gems) do
			local eff = gd.grantedEffect
			if eff and eff.support and not eff.fromItem and not eff.fromTree and not eff.legacy and not inGroup[id] then
				local lvl = usableLevel(gd)
				local can = false
				if lvl then
					for _, s in ipairs(skills) do
						if calcLib.canGrantedEffectSupportActiveSkill(eff, s) then can = true break end
					end
				end
				if can then cands[#cands + 1] = { id = id, gd = gd, level = lvl, held = held[family(gd)] } end
			end
		end
		table.sort(cands, function(a, b) return a.gd.name < b.gd.name end)

		-- `gem`'s data swapped for candidate c while the calculator runs
		local function swapped(gem, c)
			local od, ol, oe = gem.gemData, gem.level, gem.displayEffect
			gem.gemData, gem.level, gem.displayEffect = c.gd, c.level, nil
			local ok, v = pcall(dpsNow, calc, dps)
			gem.gemData, gem.level, gem.displayEffect = od, ol, oe
			return ok and pct(v, base) or nil
		end
		local list = group.gemList
		for _, c in ipairs(cands) do
			if c.held then
				c.replace = swapped(c.held.gem, c)
				c.gain = c.replace
			else
				list[#list + 1] = { level = c.level, quality = 0, count = 1, enabled = true, enableGlobal1 = true, enableGlobal2 = true,
					gemId = c.id, nameSpec = c.gd.name, skillId = c.gd.grantedEffectId, gemData = c.gd }
				local ok, v = pcall(dpsNow, calc, dps)
				list[#list] = nil
				c.add = ok and pct(v, base) or nil
				c.gain = c.add
			end
		end
		-- the best tier of each family
		local best = { }
		for _, c in ipairs(cands) do
			local f = family(c.gd)
			if c.gain and (not best[f] or c.gain > best[f].gain) then best[f] = c end
		end
		cands = { }
		for _, c in pairs(best) do cands[#cands + 1] = c end
		table.sort(cands, function(a, b) return a.gain > b.gain end)

		-- the best added ones in place of the weakest support
		local swaps = tonumber(req.swaps) or 12
		if weakest then
			local n = 0
			for _, c in ipairs(cands) do
				if n >= swaps then break end
				if not c.held then
					n = n + 1
					c.swap = swapped(weakest.gem, c)
				end
			end
		end

		local rows = { }
		for _, c in ipairs(cands) do
			if c.gain > 0.05 or (c.swap and c.swap > 0.05) then
				rows[#rows + 1] = obj({ name = c.gd.name, level = c.level, add_pct = c.add, replaces = c.held and c.held.name or nil,
					replace_pct = c.replace, swap_pct = c.swap, used_by = usedBy[c.id], lineage = c.gd.grantedEffect.isLineage or nil })
			end
		end
		out.candidates = rows
		out.tried = #cands
		out.seconds = os.clock() - t0
		return { ok = true, gems = out }
	end

	return M
end
