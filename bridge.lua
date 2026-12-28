-- AU V3 bridge: runs the scripts you send from the AU website inside this game
-- and prints their output in a console window here and back on the website.
--
-- Use:  getgenv().AU_KEY = "AU-XXXXXX-XXXXXX-XXXXXX"   (the loader on the website sets this)
--       loadstring(game:HttpGet("__SITE__/bridge.lua"))()

local SITE = (getgenv and getgenv().AU_SITE) or "__SITE__"

local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local UserInputService = game:GetService("UserInputService")
local Workspace = game:GetService("Workspace")

repeat task.wait() until Players.LocalPlayer
local player = Players.LocalPlayer

local env = (getgenv and getgenv()) or _G
if env.AUBridgeCleanup then
	pcall(env.AUBridgeCleanup)
end

local httpRequest = request or http_request or (syn and syn.request) or (http and http.request)
if not httpRequest then
	error("Your executor has no request/http_request function")
end

local KEYFILE = "AU_key.txt"
local KEY = env.AU_KEY
if (not KEY or KEY == "") and isfile and readfile then
	pcall(function()
		if isfile(KEYFILE) then
			KEY = readfile(KEYFILE)
		end
	end)
end
KEY = tostring(KEY or ""):gsub("%s+", "")
if KEY ~= "" and writefile then
	pcall(function()
		writefile(KEYFILE, KEY)
	end)
end

local running = true
local gameOk = true -- false when this game was not added on the website
local lastReason = nil
local conns = {}
local function track(c)
	table.insert(conns, c)
	return c
end

local realPrint = print

----------------------------------------------------------------
-- THEME (same look as the AltBots / mok windows)
----------------------------------------------------------------
local LOGO_IMAGE = "rbxassetid://130660434804080"
local BANNER_IMAGE = "rbxassetid://120467831884044"
local BANNER_H = 46
local WIRE_IMAGE = "rbxassetid://131276017327535"
local K = {
	wood = Color3.fromRGB(120, 82, 42),
	woodDark = Color3.fromRGB(14, 12, 10),
	panel = Color3.fromRGB(30, 23, 16),
	cream = Color3.fromRGB(238, 228, 208),
	green = Color3.fromRGB(95, 225, 95),
	red = Color3.fromRGB(235, 85, 75),
	gold = Color3.fromRGB(235, 190, 100),
	line = Color3.fromRGB(176, 128, 62),
	fadeDark = Color3.fromRGB(40, 28, 16),
	fadeLight = Color3.fromRGB(150, 104, 52),
}

local function make(className, props, parent)
	local obj = Instance.new(className)
	for key, value in pairs(props) do
		obj[key] = value
	end
	obj.Parent = parent
	return obj
end

local function stroke(obj, color, th)
	return make("UIStroke", {
		Color = color or K.line,
		Thickness = th or 1,
		ApplyStrokeMode = Enum.ApplyStrokeMode.Border,
	}, obj)
end

local function label(parent, props)
	local p = {
		BackgroundTransparency = 1,
		Font = Enum.Font.Ubuntu,
		TextSize = 12,
		TextColor3 = K.cream,
		TextXAlignment = Enum.TextXAlignment.Left,
		BorderSizePixel = 0,
	}
	for k, v in pairs(props) do
		p[k] = v
	end
	return make("TextLabel", p, parent)
end

local function button(parent, txt, props)
	local p = {
		Text = txt,
		Font = Enum.Font.Ubuntu,
		TextSize = 12,
		TextColor3 = K.cream,
		BackgroundColor3 = K.woodDark,
		BackgroundTransparency = 0.25,
		BorderSizePixel = 0,
		AutoButtonColor = true,
	}
	for k, v in pairs(props) do
		p[k] = v
	end
	local b = make("TextButton", p, parent)
	stroke(b)
	return b
end

local gui = make("ScreenGui", {
	Name = "AUBridge",
	ResetOnSpawn = false,
	IgnoreGuiInset = true,
	DisplayOrder = 998,
	ZIndexBehavior = Enum.ZIndexBehavior.Sibling,
}, nil)
do
	local done = false
	if gethui then
		done = pcall(function()
			gui.Parent = gethui()
		end) and gui.Parent ~= nil
	end
	if not done then
		done = pcall(function()
			gui.Parent = game:GetService("CoreGui")
		end) and gui.Parent ~= nil
	end
	if not done then
		gui.Parent = player:WaitForChild("PlayerGui")
	end
end

local camera = Workspace.CurrentCamera
local vp = camera and camera.ViewportSize or Vector2.new(800, 400)

local function makeDraggable(handle, target, onClick)
	local dragging = false
	local startIn, startPos, moved, curInput = nil, nil, 0, nil
	track(handle.InputBegan:Connect(function(i)
		if i.UserInputType == Enum.UserInputType.MouseButton1 or i.UserInputType == Enum.UserInputType.Touch then
			dragging = true
			curInput = i
			startIn = i.Position
			startPos = target.Position
			moved = 0
		end
	end))
	track(UserInputService.InputChanged:Connect(function(i)
		if dragging and (i == curInput or i.UserInputType == Enum.UserInputType.MouseMovement) then
			local d = i.Position - startIn
			moved = math.max(moved, d.Magnitude)
			target.Position = UDim2.new(
				startPos.X.Scale, startPos.X.Offset + d.X,
				startPos.Y.Scale, startPos.Y.Offset + d.Y
			)
		end
	end))
	track(UserInputService.InputEnded:Connect(function(i)
		if dragging and (i == curInput or i.UserInputType == Enum.UserInputType.MouseButton1) then
			dragging = false
			if moved < 6 and onClick then
				onClick()
			end
		end
	end))
end

local TB = 26
local function titleBar(parent, txt, withLogo)
	local bar = make("Frame", {
		Size = UDim2.new(1, 0, 0, TB),
		BackgroundColor3 = Color3.fromRGB(255, 255, 255),
		BorderSizePixel = 0,
		Active = true,
		ZIndex = 3,
	}, parent)
	make("UIGradient", {
		Rotation = 90,
		Color = ColorSequence.new({
			ColorSequenceKeypoint.new(0.0, K.fadeDark),
			ColorSequenceKeypoint.new(0.5, K.fadeLight),
			ColorSequenceKeypoint.new(1.0, K.fadeDark),
		}),
	}, bar)
	make("ImageLabel", {
		BackgroundTransparency = 1,
		BorderSizePixel = 0,
		Image = WIRE_IMAGE,
		ImageTransparency = 0.25,
		ScaleType = Enum.ScaleType.Stretch,
		Size = UDim2.new(1, 0, 1, 0),
		ZIndex = 4,
	}, bar)
	local x = 6
	if withLogo then
		make("ImageLabel", {
			BackgroundTransparency = 1,
			Image = LOGO_IMAGE,
			ScaleType = Enum.ScaleType.Fit,
			Size = UDim2.fromOffset(TB, TB),
			Position = UDim2.fromOffset(2, 0),
			ZIndex = 7,
		}, bar)
		x = TB + 4
	end
	label(bar, {
		Text = txt,
		Size = UDim2.new(0, 90, 1, 0),
		Position = UDim2.fromOffset(x, 0),
		TextSize = 13,
		ZIndex = 7,
	})
	return bar
end

----------------------------------------------------------------
-- WINDOW
----------------------------------------------------------------
local W = math.min(300, vp.X - 16)
local H = math.min(230, vp.Y - 16)

local main = make("Frame", {
	Name = "Window",
	Size = UDim2.fromOffset(W, H),
	Position = UDim2.new(1, -W - 8, 1, -H - 8),
	BackgroundColor3 = K.wood,
	BackgroundTransparency = 0.25,
	BorderSizePixel = 0,
	ClipsDescendants = true,
}, gui)
stroke(main, K.line, 2)
make("UIGradient", {
	Color = ColorSequence.new({
		ColorSequenceKeypoint.new(0, Color3.fromRGB(255, 255, 255)),
		ColorSequenceKeypoint.new(1, Color3.fromRGB(190, 175, 150)),
	}),
	Rotation = 90,
}, main)

local bar = titleBar(main, "AU bridge", true)
makeDraggable(bar, main)

local dot = make("Frame", {
	Size = UDim2.fromOffset(10, 10),
	Position = UDim2.new(1, -62, 0.5, -5),
	BackgroundColor3 = K.red,
	BorderSizePixel = 0,
	ZIndex = 8,
}, bar)
make("UICorner", { CornerRadius = UDim.new(1, 0) }, dot)

local clearBtn = button(bar, "clear", {
	Size = UDim2.fromOffset(34, TB - 4),
	Position = UDim2.new(1, -52, 0, 2),
	TextSize = 11,
	ZIndex = 8,
})
dot.Position = UDim2.new(1, -66, 0.5, -5)
clearBtn.Position = UDim2.new(1, -52, 0, 2)
local hideBtn = button(bar, "-", {
	Size = UDim2.fromOffset(22, TB - 4),
	Position = UDim2.new(1, -24, 0, 2),
	ZIndex = 8,
})

make("ImageLabel", {
	Name = "Banner",
	Size = UDim2.new(1, -8, 0, BANNER_H),
	Position = UDim2.fromOffset(4, TB + 4),
	BackgroundColor3 = K.woodDark,
	BackgroundTransparency = 0.2,
	BorderSizePixel = 0,
	Image = BANNER_IMAGE,
	ScaleType = Enum.ScaleType.Crop,
	ZIndex = 2,
}, main)

local logFrame = make("ScrollingFrame", {
	Size = UDim2.new(1, -8, 1, -TB - BANNER_H - 12),
	Position = UDim2.fromOffset(4, TB + BANNER_H + 8),
	BackgroundColor3 = K.panel,
	BackgroundTransparency = 0.15,
	BorderSizePixel = 0,
	ScrollBarThickness = 3,
	CanvasSize = UDim2.new(0, 0, 0, 0),
	AutomaticCanvasSize = Enum.AutomaticSize.Y,
}, main)
stroke(logFrame)
make("UIListLayout", { SortOrder = Enum.SortOrder.LayoutOrder }, logFrame)

local logCount = 0
local logLabels = {}
local function logLine(msg, kind)
	local color = K.cream
	if kind == "ok" then
		color = K.green
	elseif kind == "err" then
		color = K.red
	elseif kind == "info" then
		color = K.gold
	end
	logCount = logCount + 1
	local l = label(logFrame, {
		Font = Enum.Font.Code,
		Size = UDim2.new(1, -6, 0, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
		TextWrapped = true,
		TextColor3 = color,
		Text = tostring(msg),
		LayoutOrder = logCount,
	})
	table.insert(logLabels, l)
	if #logLabels > 150 then
		table.remove(logLabels, 1):Destroy()
	end
	task.defer(function()
		if logFrame.Parent then
			logFrame.CanvasPosition = Vector2.new(0, logFrame.AbsoluteCanvasSize.Y)
		end
	end)
end

if KEY == "" then
	logFrame.Size = UDim2.new(1, -8, 1, -TB - BANNER_H - 44)
	local keyBox = make("TextBox", {
		Size = UDim2.new(1, -8, 0, 26),
		Position = UDim2.new(0, 4, 1, -30),
		BackgroundColor3 = K.woodDark,
		BackgroundTransparency = 0.25,
		BorderSizePixel = 0,
		Font = Enum.Font.Code,
		TextSize = 12,
		TextColor3 = K.cream,
		PlaceholderText = "paste your AU key, press enter",
		PlaceholderColor3 = Color3.fromRGB(150, 140, 125),
		Text = "",
		ClearTextOnFocus = false,
	}, main)
	stroke(keyBox)
	keyBox.FocusLost:Connect(function(enter)
		local t = keyBox.Text:gsub("%s+", "")
		if enter and t ~= "" then
			KEY = t
			if writefile then
				pcall(function()
					writefile(KEYFILE, KEY)
				end)
			end
			keyBox:Destroy()
			logFrame.Size = UDim2.new(1, -8, 1, -TB - BANNER_H - 12)
			logLine("key saved, connecting...", "info")
		end
	end)
end

clearBtn.MouseButton1Click:Connect(function()
	for _, l in ipairs(logLabels) do
		l:Destroy()
	end
	logLabels = {}
end)
hideBtn.MouseButton1Click:Connect(function()
	main.Visible = false
end)

local logo = make("ImageButton", {
	Size = UDim2.fromOffset(32, 32),
	Position = UDim2.new(0, 104, 0, 6),
	BackgroundTransparency = 1,
	Image = LOGO_IMAGE,
	AutoButtonColor = false,
}, gui)
makeDraggable(logo, logo, function()
	main.Visible = not main.Visible
end)
track(RunService.Heartbeat:Connect(function(dt)
	logo.Rotation = (logo.Rotation + dt * 60) % 360
end))

----------------------------------------------------------------
-- RELAY
----------------------------------------------------------------
local function post(path, body)
	local ok, res = pcall(function()
		return httpRequest({
			Url = SITE .. path,
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json" },
			Body = HttpService:JSONEncode(body),
		})
	end)
	if not ok or not res then
		return nil, "request failed"
	end
	local code = res.StatusCode or res.status_code
	local data = nil
	if res.Body then
		pcall(function()
			data = HttpService:JSONDecode(res.Body)
		end)
	end
	if code == 200 and type(data) == "table" then
		return data
	end
	return nil, (data and data.error) or ("HTTP " .. tostring(code))
end

local function ident(extra)
	local t = { key = KEY, user = player.Name, display = player.DisplayName, place = game.PlaceId, universe = game.GameId }
	if extra then
		for k, v in pairs(extra) do
			t[k] = v
		end
	end
	return t
end

-- output waiting to go back to the website
local outbox = {}
local currentJob = 0
local function emit(text, kind)
	text = tostring(text)
	logLine(text, kind)
	table.insert(outbox, { job = currentJob, kind = kind or "", text = text })
end

task.spawn(function()
	while running do
		if #outbox > 0 then
			local job = outbox[1].job
			local kind = outbox[1].kind
			local lines = {}
			while #outbox > 0 and #lines < 40 and outbox[1].job == job and outbox[1].kind == kind do
				table.insert(lines, table.remove(outbox, 1).text)
			end
			post("/api/bridge/out", ident({ job = job, kind = kind, lines = lines }))
		end
		task.wait(0.4)
	end
end)

----------------------------------------------------------------
-- RUNNING SCRIPTS
----------------------------------------------------------------
local function joinArgs(...)
	local parts = {}
	for i = 1, select("#", ...) do
		parts[i] = tostring((select(i, ...)))
	end
	return table.concat(parts, " ")
end

local function runJob(job)
	currentJob = tonumber(job.id) or 0
	local name = tostring(job.name or "script")
	emit("running " .. name, "info")
	local fn, err = loadstring(tostring(job.code or ""), "=" .. name)
	if not fn then
		emit("syntax error: " .. tostring(err), "err")
		return
	end

	local jobId = currentJob
	local function out(text, kind)
		local prev = currentJob
		currentJob = jobId
		emit(text, kind)
		currentJob = prev
	end

	-- give the script its own print/warn so the output lands here (falls back to the game log)
	local captured = false
	pcall(function()
		local base = getfenv(fn)
		local sandbox = setmetatable({
			print = function(...)
				realPrint(...)
				out(joinArgs(...), "ok")
			end,
			warn = function(...)
				warn(...)
				out("[warn] " .. joinArgs(...), "")
			end,
		}, {
			__index = base,
			__newindex = base,
		})
		setfenv(fn, sandbox)
		captured = true
	end)

	local logConn = nil
	if not captured then
		logConn = LogService.MessageOut:Connect(function(message, mtype)
			if mtype == Enum.MessageType.MessageError then
				out(message, "err")
			elseif mtype == Enum.MessageType.MessageWarning then
				out("[warn] " .. message, "")
			else
				out(message, "ok")
			end
		end)
		task.delay(5, function()
			if logConn then
				logConn:Disconnect()
			end
		end)
	end

	task.spawn(function()
		local ok, e = pcall(fn)
		if not ok then
			out("error: " .. tostring(e), "err")
		else
			out("done", "info")
		end
	end)
end

----------------------------------------------------------------
-- POLL LOOP
----------------------------------------------------------------
local connected = false
local function setConnected(v, why)
	if v == connected then
		return
	end
	connected = v
	dot.BackgroundColor3 = v and K.green or K.red
	if v then
		emit("connected to the website", "ok")
	else
		logLine("disconnected: " .. tostring(why), "err")
	end
end

if KEY == "" then
	logLine("no key yet. Paste your AU key below (Account page on the website).", "err")
else
	logLine("AU bridge starting...", "info")
end

task.spawn(function()
	local lastWhy = nil
	while running do
		if KEY ~= "" then
			local data, why = post("/api/bridge/poll", ident())
			if data and data.supported == false then
				gameOk = false
				setConnected(true)
				lastWhy = nil
				local reason = data.reason or "This game is not currently supported by Auronyx."
				if reason ~= lastReason then
					lastReason = reason
					logLine(reason, "err")
					pcall(function()
						game:GetService("StarterGui"):SetCore("SendNotification", {
							Title = "Auronyx",
							Text = reason,
							Duration = 10,
						})
					end)
				end
			elseif data then
				gameOk = true
				lastReason = nil
				setConnected(true)
				lastWhy = nil
				for _, job in ipairs(data.jobs or {}) do
					local ok, e = pcall(runJob, job)
					if not ok then
						emit("bridge error: " .. tostring(e), "err")
					end
				end
			else
				if connected then
					setConnected(false, why)
				elseif why ~= lastWhy then
					logLine("waiting: " .. tostring(why), "err")
				end
				lastWhy = why
				if why and why:find("Bad key") then
					task.wait(20)
				end
			end
		end
		task.wait(1)
	end
end)

-- live player list for the website's Players tab
task.spawn(function()
	while running do
		if KEY ~= "" and connected and gameOk then
			local list = {}
			for _, p in ipairs(Players:GetPlayers()) do
				if p ~= player then
					local ch = p.Character
					local hum = ch and ch:FindFirstChildOfClass("Humanoid")
					table.insert(list, {
						name = p.Name,
						display = p.DisplayName,
						id = p.UserId,
						hp = hum and hum.Health or 0,
						team = p.Team and p.Team.Name or "",
					})
				end
			end
			post("/api/bridge/players", ident({ players = list }))
		end
		task.wait(3)
	end
end)

env.AUBridgeCleanup = function()
	running = false
	for _, c in ipairs(conns) do
		pcall(function()
			c:Disconnect()
		end)
	end
	pcall(function()
		gui:Destroy()
	end)
end
