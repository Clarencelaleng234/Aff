-- AU verify: proves which Roblox account you are, using the code from the Discord Verify button.
-- Run:  getgenv().AU_CODE = "your-code-here"
--       loadstring(game:HttpGet("__SITE__/verify.lua"))()
local SITE = "__SITE__"
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local player = Players.LocalPlayer
local env = (getgenv and getgenv()) or _G
local httpRequest = request or http_request or (syn and syn.request) or (http and http.request)

local function show(msg)
	print("[AU verify] " .. msg)
	pcall(function()
		game:GetService("StarterGui"):SetCore("SendNotification", { Title = "AU verify", Text = msg, Duration = 8 })
	end)
end

if not httpRequest then
	return show("your executor has no request function")
end
if not env.AU_CODE or env.AU_CODE == "" then
	return show("set getgenv().AU_CODE first")
end

local ok, res = pcall(function()
	return httpRequest({
		Url = SITE .. "/discord/ingame",
		Method = "POST",
		Headers = { ["Content-Type"] = "application/json" },
		Body = HttpService:JSONEncode({ code = env.AU_CODE, userId = player.UserId, name = player.Name }),
	})
end)
if not ok or not res then
	return show("could not reach the site")
end
local data = nil
pcall(function()
	data = HttpService:JSONDecode(res.Body)
end)
if data and data.ok then
	show("verified as " .. tostring(data.name) .. ". You can sign in on the website now.")
else
	show((data and data.error) or ("failed (HTTP " .. tostring(res.StatusCode) .. ")"))
end
