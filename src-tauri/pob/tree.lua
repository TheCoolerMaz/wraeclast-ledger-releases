-- Passive tree commands for the sidecar (loaded by sidecar.lua): "tree" exports the loaded build's
-- passive tree for drawing, "optimise" searches for a better allocation with treeopt.lua, scoring
-- every candidate with PoB's own calculation (CalcsTab misc calculator with addNodes /
-- removeNodes, the path PoB's node power uses).
--
-- What the optimiser may change: allocated main-tree points (allocMode 0). Kept exactly as in the
-- build: ascendancy nodes, weapon-set points (allocMode 1/2; must stay connected, cost nothing),
-- nodes allocated without a connection through other jewels (Voices, Megalomaniac), mastery
-- choices, jewels. Nodes in the radius of a socketed jewel that lets them be allocated without a
-- connection (From Nothing: its keystone's radius; Intuitive Leap-likes: the socket's) are free
-- nodes for the search: taken or refunded on their own, the socket kept (required).
-- Not usable: other classes' starts, ascendancy nodes, nodes locked behind an unallocated unlock
-- constraint (e.g. Oracle's Unseen Path), avoided nodes. Attribute nodes (+5 to any Attribute)
-- added by the search take the option (Str / Dex / Int) that scores best at the latest gain
-- refresh, except the ones that cover an attribute requirement the tree misses (when requirements
-- count); allocated ones keep theirs.

local treeopt = ...

return function(ctx)
	local num, obj, pick = ctx.num, ctx.obj, ctx.pick

	local M = { }

	local SKIP = { ClassStart = true, AscendClassStart = true, OnlyImage = true, Mastery = true }

	local function spec() return build.spec end

	local function classStartId(sp)
		return sp.tree.classes[sp.curClassId].startNodeId
	end

	-- weapon-set points, and allocated nodes not connected to the class start through allocated
	-- nodes that no jewel lets stand alone: kept as they are. `free` = nodes a socketed jewel lets be
	-- allocated without a connection, id → the sockets that allow it (PoB's
	-- intuitiveLeapLikesAffecting, built for every node by BuildAllDependsAndPaths: From Nothing's
	-- keystone radius, Intuitive Leap-likes' socket radius, only while the socket is allocated; the
	-- passive stat "… in Medium Radius of allocated Keystone Passive Skills can be allocated without
	-- being connected" isn't used: the search may refund the keystone), `providers` = those sockets,
	-- `loose` = free nodes allocated now without a connection (main-tree points the search may move)
	local function fixedSets(sp)
		local start = classStartId(sp)
		local seen, queue, i = { [start] = true }, { start }, 1
		while queue[i] do
			local node = sp.nodes[queue[i]]; i = i + 1
			for _, o in ipairs(node.linked) do
				if o.alloc and not seen[o.id] and not o.ascendancyName and not SKIP[o.type] then
					seen[o.id] = true
					queue[#queue + 1] = o.id
				end
			end
		end
		local free, providers, loose = { }, { }, { }
		for id, node in pairs(sp.nodes) do
			for _, p in ipairs(node.intuitiveLeapLikesAffecting or { }) do
				if (p.isJewelSocket or p.type == "Socket") and p.alloc and (p.allocMode or 0) == 0 then
					free[id] = free[id] or { }
					free[id][#free[id] + 1] = p.id
					providers[p.id] = true
				end
			end
		end
		local weapon, floating, points, granted = { }, { }, { }, { }
		for id, node in pairs(sp.allocNodes) do
			-- an item-granted socket (PoB's isFreeAllocate): no point cost, a root, never refunded (not a
			-- main-tree point the search could spend or "refund")
			if node.isFreeAllocate then granted[id] = true
			elseif not node.ascendancyName and not SKIP[node.type] then
				local mode = node.allocMode or 0
				if not seen[id] then
					if free[id] and mode == 0 then points[id] = node; loose[id] = true
					else floating[id] = true end
				elseif mode ~= 0 then weapon[id] = mode
				else points[id] = node end
			end
		end
		return weapon, floating, points, free, providers, loose, granted
	end

	-- Quest points by level: PoB's quest data (Data/QuestRewards.lua, the game's QuestRewards: twelve
	-- rewards of "+2 Weapon Set Passive Skill Points", which PoB also counts toward the main tree), each
	-- taken once the character's level reaches its zone's level. → { {level, points so far}, … } and
	-- the points at `level`.
	local function questLevels()
		local list = { }
		for _, q in ipairs(data and data.questRewards or { }) do
			if q.questPoints then list[#list + 1] = { level = q.AreaLevel or 1, points = q.questPoints } end
		end
		table.sort(list, function(a, b) return a.level < b.level end)
		local out, sum = { }, 0
		for _, q in ipairs(list) do
			sum = sum + q.points
			if out[#out] and out[#out][1] == q.level then out[#out][2] = sum else out[#out + 1] = { q.level, sum } end
		end
		if #out == 0 then out[1] = { 1, build.maxWeaponSets or 24 } end
		return out
	end
	local function questAt(level)
		local n = 0
		for _, e in ipairs(questLevels()) do if e[1] <= level then n = e[2] end end
		return n
	end
	-- Points the character has at its level, as PoB counts them (Build:EstimatePlayerProgress):
	-- level − 1 + the quest points by that level + "grants N passive skill points"; a weapon-set
	-- point is paid once however many sets use it, so the larger set's count comes off what the
	-- main tree gets. Weapon-set points allowed = the quest points + "passive points to weapon set
	-- points" (PoB's PassivePointsToWeaponSetPoints).
	local function available(weapon)
		local level = tonumber(build.characterLevel) or 1
		local quest = questAt(level)
		local mainOut = build.calcsTab and build.calcsTab.mainOutput
		local extra = mainOut and tonumber(mainOut.ExtraPoints) or 0
		local extraWs = mainOut and tonumber(mainOut.PassivePointsToWeaponSetPoints) or 0
		local ws1, ws2 = 0, 0
		for _, mode in pairs(weapon) do if mode == 1 then ws1 = ws1 + 1 elseif mode == 2 then ws2 = ws2 + 1 end end
		local wsPaid = math.max(ws1, ws2)
		return { level = level, quest = quest, extra = extra, wsPaid = wsPaid, wsAllowed = quest + extraWs,
			available = math.max(level - 1 + quest + extra - wsPaid, 0) }
	end

	---------------------------------------------------------------------------------------------
	-- Export for drawing. Positions and arcs follow PassiveTree:ProcessNode / BuildConnector.
	-- part nil: the whole tree as this build has it. part "static": what depends only on the tree
	-- version (its classes, nodes as the tree data has them, edges, bounds; 745 KB, the same for every
	-- build of the version). part "build": the rest (allocation, class, points, level …, ~10 KB) and
	-- `overrides`, this build's nodes that draw differently from the static ones (attribute choices,
	-- PoB's other hashOverrides): the static nodes with the overrides put in place are the whole
	-- tree's.
	local function nodeObj(id, node, iso)
		local n = obj({ id = id, n = node.dn, t = node.type, x = math.floor(node.x * 10 + 0.5) / 10,
			y = math.floor(node.y * 10 + 0.5) / 10, sd = node.sd or { } })
		if node.ascendancyName then n.asc = node.ascendancyName end
		if node.isAttribute then n.attr = true end
		if node.classesStart then n.cls = node.classesStart end
		if node.unlockConstraint then n.lock = node.unlockConstraint.nodes end
		if node.containJewelSocket then n.socket = true end
		if iso then n.iso = true end -- in the data but linked to nothing
		return n
	end
	local function drawn(id, node, tree) return node.x and node.type ~= "OnlyImage" and tree.nodes[id] end
	-- linked to nothing, as PassiveSpec:Init links the tree's nodes (a link to a node it leaves out
	-- counts for nothing)
	local function treeIso(sp, raw)
		for _, o in ipairs(raw.linkedId or { }) do if sp.nodes[o] then return false end end
		return true
	end
	-- a build's node that draws differently from the tree's own (PassiveSpec:ReplaceNode sets dn / sd)
	local function differs(sp, node, raw)
		return node.dn ~= raw.dn or node.sd ~= raw.sd or node.type ~= raw.type or node.x ~= raw.x or node.y ~= raw.y
			or node.ascendancyName ~= raw.ascendancyName or node.isAttribute ~= raw.isAttribute
			or node.classesStart ~= raw.classesStart or node.unlockConstraint ~= raw.unlockConstraint
			or node.containJewelSocket ~= raw.containJewelSocket or (#node.linked == 0) ~= treeIso(sp, raw)
	end
	-- own: the build's nodes (the whole tree), else the tree data's
	local function staticPart(sp, out, own)
		local tree = sp.tree
		local nodes = { }
		for id, node in pairs(sp.nodes) do
			if drawn(id, node, tree) then
				local raw = tree.nodes[id]
				nodes[#nodes + 1] = own and nodeObj(id, node, #node.linked == 0) or nodeObj(id, raw, treeIso(sp, raw))
			end
		end
		table.sort(nodes, function(a, b) return a.id < b.id end)
		local edges, seenEdge = { }, { }
		local radii = tree.orbitRadii
		for id, raw in pairs(tree.nodes) do
			local a = sp.nodes[id]
			for _, c in ipairs(raw.connections or { }) do
				local b = sp.nodes[c.id]
				if a and b and a.x and b.x and a.type ~= "OnlyImage" and b.type ~= "OnlyImage" and a.id ~= b.id
					and a.ascendancyName == b.ascendancyName then
					local k = math.min(a.id, b.id) .. ":" .. math.max(a.id, b.id)
					if not seenEdge[k] then
						seenEdge[k] = true
						local e = { a.id, b.id }
						local orbit = c.orbit or 0
						if orbit ~= 0 and radii[math.abs(orbit) + 1] then
							local r = radii[math.abs(orbit) + 1]
							local dx, dy = b.x - a.x, b.y - a.y
							local dist = math.sqrt(dx * dx + dy * dy)
							if dist < r * 2 and dist > 0 then
								local perp = math.sqrt(r * r - dist * dist / 4) * (orbit > 0 and 1 or -1)
								e[3] = math.floor((a.x + dx / 2 + perp * (dy / dist)) * 10 + 0.5) / 10
								e[4] = math.floor((a.y + dy / 2 - perp * (dx / dist)) * 10 + 0.5) / 10
								e[5] = r
							end
						elseif a.g == b.g and a.o == b.o and orbit == 0 and a.group and a.o and a.o > 0 then
							e[3], e[4], e[5] = a.group.x, a.group.y, radii[a.o + 1]
						end
						edges[#edges + 1] = e
					end
				end
			end
		end
		table.sort(edges, function(p, q) if p[1] ~= q[1] then return p[1] < q[1] end return p[2] < q[2] end)
		local classes = { }
		for cid, class in pairs(tree.classes) do
			local asc = { }
			for aid, a in pairs(class.classes) do
				if aid > 0 then asc[#asc + 1] = obj({ id = aid, name = a.id or a.name, start = a.startNodeId }) end
			end
			table.sort(asc, function(p, q) return p.id < q.id end)
			classes[#classes + 1] = obj({ id = cid, name = class.name, start = class.startNodeId, asc = asc })
		end
		table.sort(classes, function(p, q) return p.id < q.id end)
		out.version, out.classes, out.nodes, out.edges = sp.treeVersion, classes, nodes, edges
		out.bounds = { tree.min_x, tree.min_y, tree.max_x, tree.max_y }
		return out
	end
	local function buildPart(sp, out, overrides)
		local weapon, floating, points, free = fixedSets(sp)
		if overrides then
			local list, tree = { }, sp.tree
			for id, node in pairs(sp.nodes) do
				if drawn(id, node, tree) and differs(sp, node, tree.nodes[id]) then list[#list + 1] = nodeObj(id, node, #node.linked == 0) end
			end
			table.sort(list, function(a, b) return a.id < b.id end)
			out.overrides = list
		end
		local alloc, wset, floatIds, freeIds = { }, obj(), { }, { }
		for id in pairs(sp.allocNodes) do alloc[#alloc + 1] = id end
		table.sort(alloc)
		for id, mode in pairs(weapon) do wset[tostring(id)] = mode end
		for id in pairs(floating) do floatIds[#floatIds + 1] = id end
		for id in pairs(free) do freeIds[#freeIds + 1] = id end
		table.sort(freeIds)
		local n = 0
		for _ in pairs(points) do n = n + 1 end
		local av = available(weapon)
		out.level, out.quest_points, out.extra_points, out.weapon_points = av.level, av.quest, av.extra, av.wsPaid
		out.available, out.weapon_allowed, out.quest_levels = av.available, av.wsAllowed, questLevels()
		out.gold_per_refund = data and data.goldRespecPrices and data.goldRespecPrices[av.level] or nil
		out.version, out.class, out.class_id = sp.treeVersion, sp.curClassName, sp.curClassId
		out.ascendancy = sp.curAscendClassName ~= "None" and sp.curAscendClassName or nil
		out.start = classStartId(sp)
		out.alloc, out.weapon, out.floating, out.free, out.points = alloc, wset, floatIds, freeIds, n
		return out
	end
	function M.export(part)
		local sp = spec()
		if part == "static" then return staticPart(sp, { })
		elseif part == "build" then return buildPart(sp, { }, true) end
		return buildPart(sp, staticPart(sp, { }, true))
	end

	---------------------------------------------------------------------------------------------
	-- Optimise.
	--   req.mode      "improve" (start from the build's tree) | "scratch" (class start + required)
	--   req.budget    points, or "available" = what the character has at its level (default: the
	--                 build's allocated main-tree points)
	--   req.weights   [{stat, weight}]  stat "dps" = the build's DPS stat
	--   req.floors    [{stat, min}]
	--   req.attributes  true: Str / Dex / Int must meet PoB's requirements (ReqStr …)
	--   req.required, req.avoid  node ids
	--   req.max_seconds  stop after this much CPU time (optional; without it the run ends when no
	--                    branch cut helps, or on a stop request: 4–5 min at 100–115 points)
	--   req.keep_tree  improve mode: every allocated main-tree node kept, only the budget's extra added
	--   req.steps      the order to take the added nodes in (`steps`, measured from `steps_base`);
	--                  with req.from_start the whole tree's order from the class start (scratch runs too)
	---------------------------------------------------------------------------------------------
	-- The build's skill groups and PoB's DPS for each as the main skill (the Tree tab's "DPS from"
	-- picker). PoB's character import usually leaves the first group as the main skill, which may
	-- be a buff with 0 DPS. Each group's DPS is one misc-calculator run (ctx.groupDps), the build's
	-- own main skill restored afterwards with one refresh.
	local function setMain(i)
		build.mainSocketGroup = i
		build.buildFlag = true
		runCallback("OnFrame")
		ctx.refresh()
	end

	function M.skills()
		local orig = build.mainSocketGroup
		local list = { }
		local ok, err = pcall(function()
			for i, g in ipairs(build.skillsTab.socketGroupList) do
				if g.enabled ~= false and #g.gemList > 0 then
					local dps = ctx.groupDps(i)
					local label = g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec) or ("group " .. i)
					list[#list + 1] = obj({ index = i, label = label, slot = g.slot, source = g.source,
						dps = dps, full_dps = g.includeInFullDPS == true,
						needs_level = ctx.groupNeedsLevel(g) })
				end
			end
		end)
		setMain(orig)
		if not ok then return { ok = false, error = "PoB: " .. tostring(err) } end
		return { ok = true, skills = { main = orig, dps_stat = ctx.dpsStat(), list = list } }
	end

	---------------------------------------------------------------------------------------------
	-- Path of Exile 2's Build Planner file (GGG developer docs, /developer/docs/game, "Build
	-- Planner", Build object version 1, marked experimental): the loaded build's allocated passives
	-- (PassiveSkills ids = PoB's node `stringId`), ascendancy (PoB's ascendancy `internalId`, e.g.
	-- Monk1) and skill gems with their supports (BaseItemTypes ids = PoB's gem `gameId`). The game
	-- shows the passives on its tree, skill notes in the gem crafting window. Each passive's
	-- additional_text = what PoB says refunding it alone would cost this build (DPS / EHP), unless
	-- req.notes == false; attribute nodes say which attribute. Weapon-set points carry
	-- weapon_set = PoB's allocMode (1 / 2; the docs give 0–2 without saying what each means).
	-- level_interval: only with req.levels (Next points: node id → the level it is taken at). The main
	-- skill's supports carry what refunding each costs in DPS (additional_text). Not written: inventory_slots, meta gems
	-- (the format doesn't support them), item-granted skills.
	--   req.name, req.description  the build's name / description
	--   req.refund                 node ids the description lists as refunds (passives in the
	--                              planner are what to take; it has no field for refunds)
	function M.planner(req)
		local sp = spec()
		local calc, base = ctx.calculator()
		local dps = ctx.dpsStat()
		local function change(a, b)
			a, b = num(a) or 0, num(b) or 0
			if b == 0 then return nil end
			return (a / b - 1) * 100
		end
		local function worth(node)
			if req.notes == false or not calc then return nil end
			local o = calc({ removeNodes = { [node] = true } })
			local parts = { }
			local d, e = change(base[dps], o[dps]), change(base.TotalEHP, o.TotalEHP)
			if d and math.abs(d) >= 0.05 then parts[#parts + 1] = string.format("%+.1f%% DPS", d) end
			if e and math.abs(e) >= 0.05 then parts[#parts + 1] = string.format("%+.1f%% EHP", e) end
			if #parts == 0 then return nil end
			return "PoB: worth " .. table.concat(parts, ", ")
		end
		local passives, skipped = { }, 0
		local ids = { }
		for id in pairs(sp.allocNodes) do ids[#ids + 1] = id end
		table.sort(ids)
		for _, id in ipairs(ids) do
			local node = sp.nodes[id]
			if node and node.type ~= "ClassStart" and node.type ~= "AscendClassStart" then
				local sid = node.stringId or (sp.tree.nodes[id] and sp.tree.nodes[id].stringId)
				if not sid then
					skipped = skipped + 1
				else
					local p = { id = sid }
					local text = { }
					-- a levelling order (Next points): the level it's taken at, as the planner's level range
					-- (GGG: "a level range", [0, 100] in their example; what the game does with it is
					-- unverified) and in the hover text, which the game shows
					local at = req.levels and tonumber(req.levels[tostring(id)])
					if at then
						p.level_interval = { math.floor(at), 100 }
						local step = req.order and tonumber(req.order[tostring(id)])
						text[#text + 1] = string.format("Level %d%s", math.floor(at), step and string.format(" · step %d", step) or "")
					end
					if node.isAttribute and sp.hashOverrides and sp.hashOverrides[id] then
						text[#text + 1] = "Take " .. tostring(sp.hashOverrides[id].dn)
					end
					local w = worth(node)
					if w then text[#text + 1] = w end
					if #text > 0 then p.additional_text = table.concat(text, " · ") end
					if (node.allocMode or 0) > 0 then p.weapon_set = node.allocMode end
					passives[#passives + 1] = obj(p)
				end
			end
		end

		-- skills: enabled socket groups the player socketed (not item-granted), main skill first
		local groups = { }
		for i, g in ipairs(build.skillsTab.socketGroupList) do
			if g.enabled ~= false and not g.source then groups[#groups + 1] = { i = i, g = g } end
		end
		table.sort(groups, function(a, b)
			local am, bm = a.i == build.mainSocketGroup, b.i == build.mainSocketGroup
			if am ~= bm then return am end
			return a.i < b.i
		end)
		-- the main skill's supports: what PoB says each is worth (DPS without it), in their hover text
		local supportNote = { }
		if req.notes ~= false and calc and build.skillsTab.socketGroupList[build.mainSocketGroup] then
			for _, gem in ipairs(build.skillsTab.socketGroupList[build.mainSocketGroup].gemList or { }) do
				local gd = gem.gemData
				if gem.enabled ~= false and gd and gd.grantedEffect and gd.grantedEffect.support then
					gem.enabled = false
					local ok, o = pcall(calc, nil, dps == "FullDPS")
					gem.enabled = true
					local d = ok and change(base[dps], o[dps])
					if d and math.abs(d) >= 0.05 then supportNote[gem] = string.format("PoB: worth %+.1f%% DPS to the main skill", d) end
				end
			end
		end
		local skills, seen = { }, { }
		for _, e in ipairs(groups) do
			local actives, supports = { }, { }
			for _, gem in ipairs(e.g.gemList) do
				local gd = gem.gemData
				if gem.enabled ~= false and gd and gd.gameId then
					local support = gd.grantedEffect and gd.grantedEffect.support
					if support then
						-- BuildSupport: an id, or {id, additional_text} (shown in the gem crafting window)
						supports[#supports + 1] = supportNote[gem] and obj({ id = gd.gameId, additional_text = supportNote[gem] }) or gd.gameId
					elseif not (gd.tags and gd.tags.meta) then
						actives[#actives + 1] = gd.gameId
					end
				end
			end
			for n, id in ipairs(actives) do
				if not seen[id] then
					seen[id] = true
					local s = { id = id }
					if #supports > 0 and n == 1 then s.support_skills = supports end
					if e.i == build.mainSocketGroup and n == 1 then
						s.additional_text = string.format("Main skill (PoB: %s DPS)", tostring(math.floor((num(base and base[dps]) or 0) + 0.5)))
					end
					skills[#skills + 1] = obj(s)
				end
			end
		end

		local ascendancy
		if sp.curAscendClassId and sp.tree.classes[sp.curClassId].classes[sp.curAscendClassId] then
			local id = sp.tree.classes[sp.curClassId].classes[sp.curAscendClassId].internalId
			if id and id ~= "" then ascendancy = id end
		end
		local desc = { }
		if req.description and req.description ~= "" then desc[#desc + 1] = req.description end
		local refund = { }
		for _, id in ipairs(req.refund or { }) do
			local node = sp.tree.nodes[id]
			if node and node.dn then refund[#refund + 1] = node.dn end
		end
		if #refund > 0 then desc[#desc + 1] = "Refund: " .. table.concat(refund, ", ") end
		desc[#desc + 1] = "Made by Wraeclast Ledger from Path of Building's calculation. Not affiliated with or endorsed by Grinding Gear Games."
		local out = {
			name = (req.name and req.name ~= "") and req.name or "Wraeclast Ledger",
			author = "Wraeclast Ledger",
			description = table.concat(desc, "\n"),
			passives = passives,
		}
		if ascendancy then out.ascendancy = ascendancy end
		if #skills > 0 then out.skills = skills end
		return { ok = true, build = obj(out), skipped = skipped }
	end

	local optimiseInner
	-- wall-clock seconds (monotonic): a run's time limit and reported time. CPU time (os.clock) stops
	-- counting while the main process waits on its workers, so a 60 s limit would run far longer
	local wall
	do
		local ffi = require("ffi")
		if ffi.os == "Windows" then
			-- no clock_gettime in Windows' C library (ffi: "cannot resolve symbol 'clock_gettime'")
			pcall(ffi.cdef, "int QueryPerformanceCounter(int64_t *c); int QueryPerformanceFrequency(int64_t *f);")
			local c, f = ffi.new("int64_t[1]"), ffi.new("int64_t[1]")
			ffi.C.QueryPerformanceFrequency(f)
			local freq = tonumber(f[0])
			wall = function()
				ffi.C.QueryPerformanceCounter(c)
				return tonumber(c[0]) / freq
			end
		else
			pcall(ffi.cdef, "struct wl_timespec { long tv_sec; long tv_nsec; }; int clock_gettime(int clk, struct wl_timespec *tp);")
			local ts = ffi.new("struct wl_timespec")
			wall = function()
				if ffi.C.clock_gettime(1, ts) ~= 0 then return os.clock() end -- 1 = CLOCK_MONOTONIC
				return tonumber(ts.tv_sec) + tonumber(ts.tv_nsec) * 1e-9
			end
		end
	end
	-- workers: the problem of the run they serve (its run_id), kept between its regrow requests
	local regrowCache, taskSeq = nil, 0
	-- one cut set regrown and improved without the branch rework: { ok, set = ids }
	local function regrowRun(P, req)
		local T = { }
		for _, id in ipairs(req.set or { }) do T[id] = true end
		-- stop: the run's own (a stop the app sends this worker ends the regrow with its best so far)
		local Q = setmetatable({ initial = T, rework = false, parallel = false, progress = false }, { __index = P })
		local r = treeopt.run(Q)
		if r.error then return { ok = false, error = r.error } end
		local ids = { }
		for id in pairs(r.set) do ids[#ids + 1] = id end
		table.sort(ids)
		return { ok = true, set = ids }
	end
	-- req.main_skill: the socket group to count as the main skill for this run (default: the
	-- build's); the returned code keeps it, the loaded build is restored either way.
	function M.optimise(req, send, stopRequested, dispatch)
		local orig = build.mainSocketGroup
		local want = tonumber(req.main_skill)
		if want and want ~= orig then
			if not build.skillsTab.socketGroupList[want] then return { ok = false, error = "no skill group " .. want .. " in this build" } end
			setMain(want)
		end
		local ok, res = pcall(optimiseInner, req, send, stopRequested, dispatch)
		-- a worker keeps the run's main skill: its problem (and calculator) is cached for the run
		if build.mainSocketGroup ~= orig and not req.regrow then setMain(orig) end
		if not ok then return { ok = false, error = "PoB: " .. tostring(res) } end
		if res.result then
			local g = build.skillsTab.socketGroupList[want or orig]
			res.result.main_skill = g and (g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec)) or nil
		end
		return res
	end

	-- Sockets whose jewel holds other nodes in place (From Nothing's radius, nodes Voices or
	-- Megalomaniac allocate): refunding one makes PoB drop those nodes when the tree is applied, but
	-- the misc calculator scores removeNodes as if they stayed (refunding From Nothing's socket as a
	-- free point can lose 10 nodes of the applied tree, DPS 23.5M → 15.3M). Found by applying the tree without each socketed jewel's socket and counting
	-- the unconnected ("floating") nodes PoB drops; returns socket id → nodes lost. The build is
	-- restored after.
	local function anchorSockets(sp, points, floating)
		local anchors = { }
		local state = sp:CreateUndoState()
		local was = { }
		for id in pairs(sp.allocNodes) do was[#was + 1] = id end
		local tried = false
		for id in pairs(points) do
			local itemId = sp.jewels[id]
			if itemId and itemId ~= 0 and build.itemsTab.items[itemId] then
				tried = true
				local list = { }
				for _, nid in ipairs(was) do if nid ~= id then list[#list + 1] = nid end end
				local overrides = copyTable(state.hashOverrides, true)
				overrides[id] = nil
				sp:ImportFromNodeList(nil, state.classId, state.ascendClassId, state.secondaryAscendClassId, list,
					state.weaponSets, overrides, state.masteryEffects)
				sp:BuildAllDependsAndPaths()
				local lost = 0
				for _, nid in ipairs(was) do
					-- only nodes allocated without a connection: the rest went because the socket was
					-- on their path, which the search accounts for itself
					if floating[nid] and not (sp.nodes[nid] and sp.nodes[nid].alloc) then lost = lost + 1 end
				end
				if lost > 0 then
					local cut = { }
					for nid in pairs(points) do
						if nid ~= id and sp.jewels[nid] and sp.jewels[nid] ~= 0 and not (sp.nodes[nid] and sp.nodes[nid].alloc) then cut[nid] = true end
					end
					anchors[id] = { lost = lost, cut = cut }
				end
				sp:RestoreUndoState(state)
			end
		end
		-- a socket that only loses them because it's on the path to another such socket isn't one; one
		-- that loses more than those sockets hold has nodes of its own and stays (else any cut anchor
		-- would make it "on the path", and its own held nodes could be lost)
		for id, a in pairs(anchors) do
			local theirs, any = 0, false
			for nid in pairs(a.cut) do if anchors[nid] then theirs, any = theirs + anchors[nid].lost, true end end
			if any and a.lost <= theirs then a.onPath = true end
		end
		local out = { }
		for id, a in pairs(anchors) do if not a.onPath then out[id] = a.lost end end
		anchors = out
		if tried then
			sp:BuildAllDependsAndPaths()
			build.buildFlag = true
			ctx.refresh()
		end
		return anchors
	end

	optimiseInner = function(req, send, stopRequested, dispatch)
		if req.regrow and regrowCache and regrowCache.key == req.run_id then return regrowRun(regrowCache.P, req) end
		local sp = spec()
		if not ctx.calculator() then return { ok = false, error = "no build loaded" } end
		local start = classStartId(sp)
		local weapon, floating, points, free, providers, loose, granted = fixedSets(sp)
		-- From Nothing's held nodes count as lost when its socket goes, like any jewel's
		local heldNodes = { }
		for id in pairs(floating) do heldNodes[id] = true end
		for id in pairs(loose) do heldNodes[id] = true end
		local anchors = anchorSockets(sp, points, heldNodes)
		local calc, base = ctx.calculator()
		local dps = ctx.dpsStat()
		local useFull = dps == "FullDPS"

		local avoid, required = { }, { }
		for _, id in ipairs(req.avoid or { }) do avoid[id] = true end
		for _, id in ipairs(req.required or { }) do required[id] = true end

		-- unlock constraints met by allocated nodes; main-tree constraint nodes become required
		local implied = { }
		local function unlocked(node)
			if not node.unlockConstraint then return true end
			for _, cid in ipairs(node.unlockConstraint.nodes) do
				local c = sp.nodes[cid]
				if not c or not c.alloc then return false end
			end
			return true
		end
		-- "keep_tree" (Next points): nothing refunded, the budget's extra points only added. An allocated
		-- node marked avoid stays too (dropped from the usable set, keep_tree would refund it and spend
		-- its point elsewhere); avoid only keeps new points off it
		local keepTree = req.keep_tree and req.mode ~= "scratch"
		local usable = { }
		for id, node in pairs(sp.nodes) do
			if not node.ascendancyName and not SKIP[node.type] and node.x and (not avoid[id] or keepTree and points[id])
				and not weapon[id] and not floating[id] and unlocked(node) and not node.isMultipleChoiceOption then
				usable[id] = node
				if node.unlockConstraint and (node.alloc or required[id]) then
					for _, cid in ipairs(node.unlockConstraint.nodes) do
						if points[cid] then implied[cid] = true end
					end
				end
			end
		end
		for id in pairs(implied) do required[id] = true end
		for id in pairs(anchors) do required[id] = true end
		if keepTree then for id in pairs(points) do if usable[id] then required[id] = true end end end
		-- a socket whose jewel lets nodes stand alone stays: the search may take them unconnected
		for id in pairs(providers) do if usable[id] then required[id] = true end end
		local freeUse = { }
		for id, by in pairs(free) do
			if usable[id] then
				for _, sid in ipairs(by) do if required[sid] then freeUse[id] = true end end
			end
		end
		for id in pairs(required) do
			local node = sp.nodes[id]
			if not node then return { ok = false, error = "required node " .. id .. " isn't in this tree" } end
			if not usable[id] then
				local why = avoid[id] and "it's also marked avoid"
					or node.ascendancyName and "ascendancy nodes are kept as in the build"
					or weapon[id] and "it's a weapon-set point (kept as in the build)"
					or not unlocked(node) and "it's locked behind a node the build hasn't allocated"
					or "the optimiser can't allocate it"
				return { ok = false, error = string.format("required node %s (%d): %s", node.dn or "?", id, why) }
			end
		end

		local adj = { }
		local inGraph = function(id) return usable[id] or id == start or weapon[id] end
		for id in pairs(sp.nodes) do
			if inGraph(id) then
				local list = { }
				for _, o in ipairs(sp.nodes[id].linked) do
					if inGraph(o.id) and o.id ~= id then list[#list + 1] = o.id end
				end
				adj[id] = list
			end
		end

		-- objective: Σ weight × ln(stat ÷ the build's stat), minus a penalty for missed floors. Ratios,
		-- so +10% of one stat is worth +10% of another at equal weights however far either has grown.
		-- (A sum of plain relative changes lets a stat that has grown 20× outweigh the rest: at 115
		-- points on a real build, +15% DPS for −42% EHP scores higher.) A stat
		-- the build has at 0 or below has no ratio: it counts its change ÷ 100. A stat falling to 0
		-- counts as a hundredth of the build's.
		local lower = { }
		for _, s in ipairs(ctx.STATS) do if s.lower_better then lower[s.stat] = true end end
		local weights, wsum = { }, 0
		for _, w in ipairs(req.weights or { }) do
			local stat = w.stat == "dps" and dps or w.stat
			if (w.weight or 0) ~= 0 then
				weights[#weights + 1] = { stat = stat, weight = w.weight, base = num(base[stat]) or 0 }
				wsum = wsum + math.abs(w.weight)
			end
		end
		if #weights == 0 then return { ok = false, error = "give at least one stat a weight" } end
		local floors = { }
		for _, f in ipairs(req.floors or { }) do
			if f.min then floors[#floors + 1] = { stat = f.stat == "dps" and dps or f.stat, min = f.min } end
		end
		-- "keep": stats that mustn't end below the build's own value (the goal presets: keep DPS / EHP
		-- as they are), floors at this run's base, so the DPS skill and gear of the run are what count
		for _, k in ipairs(req.keep or { }) do
			local stat = k == "dps" and dps or k
			local v = num(base[stat])
			if v and v > 0 then floors[#floors + 1] = { stat = stat, min = v, keep = true } end
		end
		local penaltyK = 10 * math.max(wsum, 1)
		local function shortfall(output)
			local pen = 0
			for _, f in ipairs(floors) do
				local v = num(output[f.stat]) or 0
				-- a "keep" floor is ten times as firm: with DPS 1 / EHP 1, a 1% DPS shortfall costs 2.0,
				-- more than any EHP gain short of ×7 is worth (a plain floor's 0.2 is outweighed by +25%)
				if v < f.min then pen = pen + (f.keep and 10 or 1) * (f.min - v) / math.max(math.abs(f.min), 1) end
			end
			if req.attributes then
				for _, a in ipairs({ "Str", "Dex", "Int" }) do
					local need, have = num(output["Req" .. a]) or 0, num(output[a]) or 0
					if have < need then pen = pen + (need - have) / math.max(need, 1) end
				end
			end
			return pen
		end
		-- refunds (My tree): each costs `refundCost` (a refund must raise the score by at least
		-- refund_min_pct %, as +x% of one stat at weight 1), and past max_refunds the floor penalty per
		-- one. Gold is what the game charges: PoB's goldRespecPrices at the character's level per point
		local refundCost = 0
		if tonumber(req.refund_min_pct) and tonumber(req.refund_min_pct) > 0 then refundCost = math.log(1 + tonumber(req.refund_min_pct) / 100) end
		local maxRefunds = tonumber(req.max_refunds)
		local function refunds(S)
			local n = 0
			for id in pairs(points) do if not S[id] then n = n + 1 end end
			return n
		end
		local function refundPenalty(S)
			if req.mode == "scratch" then return 0 end
			local n = refunds(S)
			return refundCost * n + (maxRefunds and n > maxRefunds and penaltyK * (n - maxRefunds) or 0)
		end
		local goldPerRefund = data and data.goldRespecPrices and data.goldRespecPrices[tonumber(build.characterLevel) or 1] or nil
		local function objective(output)
			local s = 0
			for _, w in ipairs(weights) do
				local v = num(output[w.stat]) or 0
				local d
				if w.base > 0 then d = math.log(math.max(v / w.base, 0.01))
				else d = (v - w.base) / 100 end
				if lower[w.stat] then d = -d end
				s = s + w.weight * d
			end
			return s - penaltyK * shortfall(output)
		end

		-- attribute nodes the search adds take the option `attrChoice` (the one the latest refresh found
		-- best), except that, with attribute requirements on, enough of them go to an attribute short of
		-- its requirement to cover it (with one option for all, a level 14 Huntress whose scratch tree
		-- is 6 Int short would put all 8 on Intelligence, when 2 Int + 6 Str score far higher: her staff
		-- gives weapon damage per Strength)
		local attrChoice, attrNodes = 1, { }
		local OPT_STAT = { Strength = "Str", Dexterity = "Dex", Intelligence = "Int" }
		local function nodeFor(id, opt)
			local node = sp.nodes[id]
			if node.isAttribute and not node.alloc then
				opt = opt or attrChoice
				local k = id .. ":" .. opt
				if not attrNodes[k] then
					-- a shallow copy: ReplaceNode and ProcessStats give it its own sd / mods / modList and
					-- leave the rest as the tree's. (A deep copy through PoB's copyTableSafe would write
					-- each copy's fields into the shared tree's option nodes, so every copy also copies
					-- the ones before it: gigabytes within a run. The sidecar replaces copyTableSafe too)
					local n = copyTableSafe(sp.tree.nodes[id], true, true)
					sp:ReplaceNode(n, n.options[opt])
					sp.tree:ProcessStats(n)
					attrNodes[k] = n
				end
				return attrNodes[k]
			end
			return node
		end
		local evalMs, evalN = 0, 0
		local function calcWith(S, assign)
			local add, rem = { }, { }
			for id in pairs(S) do if not points[id] then add[nodeFor(id, assign[id])] = true end end
			for id, node in pairs(points) do if not S[id] then rem[node] = true end end
			local t = os.clock()
			local out = calc({ addNodes = add, removeNodes = rem }, useFull)
			evalMs = evalMs + (os.clock() - t) * 1000
			evalN = evalN + 1
			return out
		end
		-- → PoB's output for S and the option each added attribute node took (id → option index; absent =
		-- attrChoice). Deterministic for S and attrChoice, which the memo key carries (salt).
		local function output(S)
			local assign = { }
			local out = calcWith(S, assign)
			if not req.attributes then return out, assign end
			local ids = { }
			for id in pairs(S) do
				if not points[id] and sp.nodes[id].isAttribute then ids[#ids + 1] = id end
			end
			if #ids == 0 then return out, assign end
			table.sort(ids)
			local opts = sp.tree.nodes[ids[1]].options
			-- a few rounds: "% increased attributes" makes a node worth more than its +5
			for _ = 1, 3 do
				local count = { }
				for i = 1, #opts do count[i] = 0 end
				for _, id in ipairs(ids) do local o = assign[id] or attrChoice count[o] = count[o] + 1 end
				local want = { }
				for i, opt in ipairs(opts) do
					if i ~= attrChoice then
						local a = OPT_STAT[opt.name]
						local short = a and (num(out["Req" .. a]) or 0) - (num(out[a]) or 0) or 0
						want[i] = count[i] + (short > 0 and math.ceil(short / 5) or 0)
					end
				end
				local changed = false
				for i, n in pairs(want) do if n ~= count[i] then changed = true end end
				if not changed then break end
				-- the lowest ids go to the short attributes (in option order), the rest to attrChoice
				local j, nextAssign = 1, { }
				for i = 1, #opts do
					for _ = 1, want[i] or 0 do
						if j <= #ids then
							nextAssign[ids[j]] = i
							j = j + 1
						end
					end
				end
				-- the same assignment as this round's (every id already taken, say) gives the same
				-- output: stop (recalculating it would be 7-37% of the optimiser's PoB calcs)
				local same = true
				for id, o in pairs(nextAssign) do if assign[id] ~= o then same = false break end end
				if same then for id in pairs(assign) do if nextAssign[id] == nil then same = false break end end end
				if same then break end
				assign = nextAssign
				out = calcWith(S, assign)
			end
			return out, assign
		end

		local budget = req.budget
		local current = 0
		for _ in pairs(points) do current = current + 1 end
		-- "available": the points the character has at its level (breakpoint runs)
		if budget == "available" then budget = math.max(available(weapon).available, current) end
		budget = tonumber(budget) or current
		local initial
		if req.mode ~= "scratch" then
			initial = { }
			for id in pairs(points) do if usable[id] then initial[id] = true end end
		end

		local stopAt = tonumber(req.max_seconds) and wall() + tonumber(req.max_seconds)
		local lastPoll = 0
		local timedOut = false
		-- a heap still over MEM_STOP_MB after a full collection stops the run with its best so far,
		-- under the sidecar's address-space ceiling (pob.rs SIDECAR_MEM_MB)
		local memStopped = false
		local MEM_STOP_MB = tonumber(req.mem_stop_mb) or 3072
		local P = {
			clock = wall,
			adj = adj, start = start, fixed = (function() local f = { } for id, set in pairs(weapon) do f[id] = set end for id in pairs(granted) do f[id] = "root" end return f end)(),
			required = required, free = freeUse, budget = budget, initial = initial,
			pairs = req.pairs ~= false,
			targets = (function()
				local t = { }
				for id in pairs(usable) do
					local ty = sp.nodes[id].type
					if ty == "Notable" or ty == "Keystone" then t[id] = true end
				end
				return t
			end)(),
			eval = function(S) return objective(output(S)) - refundPenalty(S) end,
			-- refresh changes the option added attribute nodes take: scores under another aren't reused
			salt = function() return attrChoice end,
			key = function(id)
				local node = sp.nodes[id]
				if node.isAttribute and not node.alloc then return "attribute" end
				if node.type == "Socket" or node.containJewelSocket or (node.modKey or "") == "" then return "id:" .. id end
				return node.modKey
			end,
			refresh = function(S)
				-- pick the attribute option that scores best on the current allocation
				local probe
				for id, node in pairs(usable) do
					if node.isAttribute and not node.alloc and not S[id] then probe = id break end
				end
				if not probe then return end
				local best, bestScore
				for i = 1, 3 do
					attrChoice = i
					S[probe] = true
					local sc = objective(output(S)) - refundPenalty(S)
					S[probe] = nil
					if not bestScore or sc > bestScore then best, bestScore = i, sc end
				end
				attrChoice = best
			end,
			progress = function(t) send({ progress = obj(t) }) end,
			stop = function()
				if stopAt and wall() > stopAt then timedOut = true return true end
				local now = wall()
				if now - lastPoll < 0.2 then return false end
				lastPoll = now
				if collectgarbage("count") > MEM_STOP_MB * 1024 then
					collectgarbage("collect")
					if collectgarbage("count") > MEM_STOP_MB * 1024 then memStopped = true return true end
				end
				return stopRequested()
			end,
		}
		-- a worker (another sidecar with the same build, started by the app for this run): regrow and
		-- improve one cut set, the problem kept for the run's next ones
		if req.regrow then
			regrowCache = { key = req.run_id, P = P }
			-- warm: only the problem set up (while the main run is still growing its first tree)
			if req.warm then return { ok = true } end
			return regrowRun(P, req)
		end
		-- the main run with workers: the rework sends its cuts to them in batches
		if dispatch and (tonumber(req.workers) or 0) > 0 then
			P.parallelN = tonumber(req.workers)
			P.parallel = function(sets)
				local tasks = { }
				for i, T in ipairs(sets) do
					local ids = { }
					for id in pairs(T) do ids[#ids + 1] = id end
					table.sort(ids)
					taskSeq = taskSeq + 1
					tasks[i] = { id = taskSeq, set = ids }
				end
				local got = dispatch(tasks)
				local out = { }
				for i, t in ipairs(tasks) do
					local r = got[t.id]
					if type(r) == "table" then
						local R = { }
						for _, id in ipairs(r) do R[id] = true end
						out[i] = R
					end
				end
				return out
			end
		end
		local res = treeopt.run(P)
		if res.error then return { ok = false, error = res.error, needed = res.needed } end
		-- the final tree's added attribute nodes take whichever option scores best on it (the search's
		-- last pick was made on an earlier tree)
		do
			local anyAttr = false
			for id in pairs(res.set) do
				if not points[id] and sp.nodes[id].isAttribute then anyAttr = true break end
			end
			if anyAttr then
				local best, bestScore
				for i = 1, 3 do
					attrChoice = i
					local sc = objective(output(res.set)) - refundPenalty(res.set)
					if not bestScore or sc > bestScore then best, bestScore = i, sc end
				end
				attrChoice = best
				res.score = bestScore
			end
		end

		-- the chosen tree as a build: apply it, take PoB's full output and the code, then restore
		local S = res.set
		local beforeStats = pick(base)
		for _, a in ipairs({ "Str", "Dex", "Int", "ReqStr", "ReqDex", "ReqInt" }) do beforeStats[a] = num(base[a]) end
		local evalOut, assign = output(S)
		-- "steps" (Next points): the order to take the added nodes in, as moves from the nodes kept, each
		-- scored with the options the final tree's attribute nodes take (a choice is paid for once)
		-- "from_start" (a plan's breakpoints below its level): the order to take the whole tree in from the
		-- class start, not just the added nodes. `steps_base` = what the first step is measured from (the
		-- kept nodes' stats; the build before refunds isn't it)
		-- a scratch run (no `initial`) with from_start: its fresh tree's order from the class start (the
		-- Optimise card's "From scratch": a clean tree now, then the rest in order), every attribute node
		-- taking the final tree's choice
		local steps, stepsError, stepsBase
		if req.steps and (initial or req.from_start) then
			local fixedAssign = { }
			for id in pairs(S) do
				if (not initial or not points[id]) and sp.nodes[id].isAttribute then fixedAssign[id] = assign[id] or attrChoice end
			end
			local function stepScore(T) return objective(calcWith(T, fixedAssign)) - refundPenalty(T) end
			local kept = { }
			if not req.from_start then
				for id in pairs(S) do if points[id] then kept[id] = true end end
			end
			do
				local out0, n0 = calcWith(kept, fixedAssign), 0
				for _ in pairs(kept) do n0 = n0 + 1 end
				stepsBase = obj({ points = n0, dps = num(out0[dps]), ehp = num(out0.TotalEHP), str = num(out0.Str), dex = num(out0.Dex), int = num(out0.Int) })
			end
			local o = treeopt.order({
				adj = adj, start = start, free = freeUse, eval = stepScore, initial = kept, target = S,
				fixed = (function() local f = { } for id, set in pairs(weapon) do f[id] = set end for id in pairs(granted) do f[id] = "root" end return f end)(),
			})
			stepsError = o.error
			if o.steps and #o.steps > 0 then
				steps = { }
				local T, n = { }, 0
				for id in pairs(kept) do T[id] = true end
				for id in pairs(kept) do n = n + 1 end
				for _, st in ipairs(o.steps) do
					for _, id in ipairs(st.nodes) do T[id] = true end
					n = n + #st.nodes
					local out = calcWith(T, fixedAssign)
					local take = { }
					for _, id in ipairs(st.nodes) do
						if fixedAssign[id] then
							take[#take + 1] = obj({ id = id, attribute = sp.tree.nodes[id].options[fixedAssign[id]].name })
						end
					end
					local names = { }
					for _, id in ipairs(st.nodes) do names[#names + 1] = sp.nodes[id].dn or tostring(id) end
					-- only attributes: attribute choices, or nodes whose every line is "+N to <attributes>"
					-- (a node with no lines, a jewel socket, isn't)
					local attrOnly = true
					for _, id in ipairs(st.nodes) do
						local node = sp.nodes[id]
						if not node.isAttribute then
							if #(node.sd or { }) == 0 then attrOnly = false break end
							for _, line in ipairs(node.sd or { }) do
								local what = line:match("^%+%d+ to (.+)$")
								local rest = what and what:gsub("all Attributes", ""):gsub("Strength", ""):gsub("Dexterity", ""):gsub("Intelligence", ""):gsub("and", ""):gsub("[%s,]", "")
								if rest ~= "" then attrOnly = false break end
							end
						end
						if not attrOnly then break end
					end
					steps[#steps + 1] = obj({ nodes = st.nodes, names = names, points = n, score = st.score, dps = num(out[dps]), ehp = num(out.TotalEHP),
						str = num(out.Str), dex = num(out.Dex), int = num(out.Int), attr_only = attrOnly or nil,
						attributes = #take > 0 and take or nil })
				end
			end
		end
		local state = sp:CreateUndoState()
		local hashList, added, removed = { }, { }, { }
		for id in pairs(sp.allocNodes) do
			if not points[id] then hashList[#hashList + 1] = id end
		end
		for id in pairs(S) do
			hashList[#hashList + 1] = id
			if not points[id] then added[#added + 1] = id end
		end
		for id in pairs(points) do if not S[id] then removed[#removed + 1] = id end end
		table.sort(added); table.sort(removed)
		local overrides = copyTable(state.hashOverrides, true)
		for _, id in ipairs(removed) do overrides[id] = nil end
		sp:ImportFromNodeList(nil, state.classId, state.ascendClassId, state.secondaryAscendClassId, hashList,
			state.weaponSets, overrides, state.masteryEffects)
		-- "Strength", or "Strength ×6, Intelligence ×2" when requirements took some
		local attrName
		do
			local count, order = { }, { }
			for _, id in ipairs(added) do
				if sp.nodes[id].isAttribute then
					local opt = assign[id] or attrChoice
					sp:SwitchAttributeNode(id, opt)
					local name = sp.tree.nodes[id].options[opt].name
					if not count[name] then count[name] = 0 order[#order + 1] = name end
					count[name] = count[name] + 1
				end
			end
			if #order == 1 then attrName = order[1]
			elseif #order > 1 then
				table.sort(order, function(a, b) return count[a] > count[b] or count[a] == count[b] and a < b end)
				local parts = { }
				for _, name in ipairs(order) do parts[#parts + 1] = name .. " ×" .. count[name] end
				attrName = table.concat(parts, ", ")
			end
		end
		sp:BuildAllDependsAndPaths()
		-- nodes PoB didn't keep (its pathing rules dropped them): should be none; reported if not
		local dropped = { }
		for id in pairs(S) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
		-- and the nodes kept as in the build (allocated through jewels, weapon-set points)
		for id in pairs(floating) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
		for id in pairs(weapon) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
		table.sort(dropped)
		build.buildFlag = true
		runCallback("OnFrame")
		local code = pobBuildCode()
		local _, after = build.calcsTab:GetMiscCalculator()
		local afterStats = pick(after)
		for _, a in ipairs({ "Str", "Dex", "Int", "ReqStr", "ReqDex", "ReqInt" }) do afterStats[a] = num(after[a]) end
		local afterObjective = objective(after) - refundPenalty(S)
		local floorRows = { }
		for _, f in ipairs(floors) do
			floorRows[#floorRows + 1] = obj({ stat = f.stat, min = f.min, before = num(base[f.stat]), after = num(after[f.stat]),
				met = (num(after[f.stat]) or 0) >= f.min * (1 - 1e-9), keep = f.keep or nil })
		end
		local attrMet = true
		if req.attributes then
			for _, a in ipairs({ "Str", "Dex", "Int" }) do
				if (num(after[a]) or 0) < (num(after["Req" .. a]) or 0) then attrMet = false end
			end
		end
		-- restore the build
		sp:RestoreUndoState(state)
		build.buildFlag = true
		runCallback("OnFrame")
		ctx.refresh()

		local nodes = { }
		for id in pairs(S) do nodes[#nodes + 1] = id end
		table.sort(nodes)
		local held = { }
		for id, lost in pairs(anchors) do
			local item = build.itemsTab.items[sp.jewels[id]]
			held[#held + 1] = obj({ id = id, jewel = item and item.name or "?", nodes = lost })
		end
		table.sort(held, function(a, b) return a.id < b.id end)
		return { ok = true, result = obj({
			held_sockets = held,
			mode = initial and "improve" or "scratch", nodes = nodes, added = added, removed = removed,
			points = res.points, budget = budget, current_points = current, unspent = res.unspent,
			objective = afterObjective, objective_search = res.score, objective_before = objective(base),
			-- the search's misc-calculator score vs PoB's full recalculation of the applied tree
			check_dps = num(evalOut[dps]), dps_stat = dps,
			before = beforeStats, after = afterStats, floors = floorRows, attributes_met = attrMet,
			attribute = attrName, evals = res.evals, seconds = res.seconds, eval_ms = evalN > 0 and evalMs / evalN or nil,
			stopped = res.stopped and not timedOut and not memStopped, timed_out = timedOut, memory_stopped = memStopped or nil,
			passes = res.passes, code = code,
			connect_points = res.connectPoints, dropped = dropped, reworks = res.reworks, rework_wins = res.reworkWins,
			refunds = #removed, gold_per_refund = goldPerRefund, refund_gold = goldPerRefund and goldPerRefund * #removed or nil,
			level = tonumber(build.characterLevel), available = available(weapon).available, keep_tree = keepTree or nil,
			quest_levels = questLevels(),
			steps = steps, steps_error = stepsError, steps_base = stepsBase, from_start = req.from_start and true or nil, workers = P.parallelN,
		}) }
	end

	---------------------------------------------------------------------------------------------
	-- Tree variants (Character / Tree tabs): a variant is the loaded build's main-tree points
	-- (allocMode 0, connected; what the optimiser changes) and the option each attribute node
	-- takes. Everything else (ascendancy, weapon-set points, nodes held by jewels, masteries) comes
	-- from the build it is applied to.
	local function attrName(sp, id)
		local o = sp.hashOverrides and sp.hashOverrides[id]
		local tn = sp.tree.nodes[id]
		if not (tn and tn.isAttribute and tn.options) then return nil end
		if o then
			for _, opt in ipairs(tn.options) do
				if opt.name == o.dn or opt.name == o.name then return opt.name end
			end
		end
		return nil
	end

	function M.variant()
		local sp = spec()
		local _, _, points = fixedSets(sp)
		local nodes, attrs = { }, obj()
		for id in pairs(points) do
			nodes[#nodes + 1] = id
			local a = attrName(sp, id)
			if a then attrs[tostring(id)] = a end
		end
		table.sort(nodes)
		return { ok = true, variant = obj({ nodes = nodes, attrs = attrs }) }
	end

	-- req.nodes (main-tree points), req.attrs ({id: "Strength" …}) → the loaded build with that
	-- main tree as a code, and the variant's nodes PoB didn't keep (pathing: a weapon-set point or
	-- jewel the variant relied on is gone). The loaded build is restored.
	function M.apply(req)
		local sp = spec()
		local weapon, floating, points = fixedSets(sp)
		local want = { }
		for _, id in ipairs(req.nodes or { }) do
			id = tonumber(id)
			if id and sp.nodes[id] and not sp.nodes[id].ascendancyName then want[id] = true end
		end
		local state = sp:CreateUndoState()
		local hashList = { }
		for id in pairs(sp.allocNodes) do
			if not points[id] then hashList[#hashList + 1] = id end
		end
		for id in pairs(want) do hashList[#hashList + 1] = id end
		local seen, list = { }, { }
		for _, id in ipairs(hashList) do if not seen[id] then seen[id] = true; list[#list + 1] = id end end
		local overrides = copyTable(state.hashOverrides, true)
		for id in pairs(points) do if not want[id] then overrides[id] = nil end end
		local ok, err = pcall(function()
			sp:ImportFromNodeList(nil, state.classId, state.ascendClassId, state.secondaryAscendClassId, list,
				state.weaponSets, overrides, state.masteryEffects)
			for k, name in pairs(req.attrs or { }) do
				local id = tonumber(k)
				local tn = id and sp.tree.nodes[id]
				if want[id] and tn and tn.isAttribute and tn.options then
					for i, opt in ipairs(tn.options) do
						if opt.name == name then sp:SwitchAttributeNode(id, i) break end
					end
				end
			end
			sp:BuildAllDependsAndPaths()
		end)
		local code, dropped = nil, { }
		if ok then
			for id in pairs(want) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
			for id in pairs(floating) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
			for id in pairs(weapon) do if not sp.nodes[id] or not sp.nodes[id].alloc then dropped[#dropped + 1] = id end end
			table.sort(dropped)
			build.buildFlag = true
			runCallback("OnFrame")
			code = pobBuildCode()
		end
		sp:RestoreUndoState(state)
		build.buildFlag = true
		runCallback("OnFrame")
		ctx.refresh()
		if not ok then return { ok = false, error = "applying the tree: " .. tostring(err) } end
		return { ok = true, code = code, dropped = dropped }
	end

	return M
end
