import string
import time
import requests
import re
import json
import praw
import argparse
import traceback
import sys
sys.path.insert(0, '.')
import Config
import swap
from prawcore.exceptions import NotFound
sys.path.insert(0, "logger")
import logger
sys.path.insert(0, "Discord")
import confirm_transaction


parser = argparse.ArgumentParser()
parser.add_argument('sub_name', metavar='C', type=str)
args = parser.parse_args()
arg_sub_name = args.sub_name.lower()

time_limit_minutes = 30
time_limit = time_limit_minutes * 60 # Seconds

request_url = "http://0.0.0.0:8000"

bot_username = "Swap Bot#0749"
config = Config.Config(arg_sub_name)

reddit = praw.Reddit(client_id=config.discord_config.reddit_pairing_config['client_id'], client_secret=config.discord_config.reddit_pairing_config['client_secret'], user_agent='Swap Bot for Account Linking v1.0 (by u/RegExr)', refresh_token=config.discord_config.reddit_pairing_config['refresh_token'])

baseURL = "https://discordapp.com/api/channels/{}/messages".format(config.discord_config.pairing_channel)
logBaseURL = "https://discordapp.com/api/channels/{}/messages".format(config.discord_config.log_channel)
roleURL = "https://discordapp.com/api/guilds/" + config.discord_config.server_id + "/members/{}/roles/{}"
deleteMessageURL = "https://discordapp.com/api/channels/{}/messages/{}"
headers = {"Authorization":"Bot {}".format(config.discord_config.token),
	"User-Agent":"SwapBot (https://www.regexr.tech, v0.1)",
	"Content-Type":"application/json"}

reddit_message_subject = "Please Confirm Your Identity on the " + args.sub_name + " discord server"

def decode(text):
	printable = set(string.printable)
	return ''.join(filter(lambda x: x in printable, text))
	try:
		return text.encode('utf-8').decode('utf-8').encode('ascii', 'ignore').replace("\u002F", "/")
	except:
		try:
			return text.decode('utf-8').encode('ascii', 'ignore').replace("\u002F", "/")
		except Exception as e:
			return text.decode('cp1252').encode('ascii', 'ignore').replace("\u002F", "/")

def get_username_from_text(text, usernames_to_ignore=[]):
	pattern = re.compile("u\/([A-Za-z0-9_-]+)")
	found = re.findall(pattern, text.lower())
	username = ""
	for found_username in found:
		found_username = found_username.lower()
		if found_username not in [x.lower() for x in usernames_to_ignore]:
			username = found_username
			break
	return username.lower()

def get_reddit_messages(reddit):
	messages = []
	try:
		for message in reddit.inbox.unread():
			if not message.was_comment:
				messages.append(message)
			else:
				message.mark_read()
	except Exception as e:
		pass

	return messages

def send_reddit_message(reddit_username, discord_username, reddit, time_limit_minutes, pending_requests, discord_user_id, discord_message_id, server_id):
	reddit.redditor(reddit_username).message(subject=reddit_message_subject, message="A request has been sent from " + discord_username + " on discord to link that account with your Reddit account. If you authorized this request, please reply to this message.\n\n##If you did **NOT** authorize this request, please **ignore this message.**\n\nThanks!")
	requests.post(request_url + "/add-account-pairing-request/", data={"discord_user_id": discord_user_id, "reddit_username": reddit_username, "request_timestamp": time.time(), 'discord_message_id': discord_message_id, 'server_id': server_id})
	return "Sending a message to u/" + reddit_username + " on Reddit. Please respond to the bot via Reddit to confirm your identity. If you do not reply within " + str(time_limit_minutes) + " minutes, you will need to restart this process."

def main(config):
	# Only run if we specify a pairing channel
	if not config.discord_config or not config.discord_config.pairing_channel:
		return

	r = confirm_transaction.send_request(confirm_transaction.GET, baseURL, headers)
	try:
		messages = r.json()
	except Exception as e:
		logger.log("Unable to get discord messages for community " + config.subreddit_name + " with returned status " + str(r) + " and text " + r.text, e)
		messages = []

	pending_requests = requests.get(request_url + "/get-pending-account-pairing-requests/").json()
	paired_usernames = requests.get(request_url + "/get-paired-usernames/").json()

	to_skip = []

	# Check Discord for messages
	for message in messages:
		discord_username = message['author']['username'] + "#" + message['author']['discriminator']
		discord_username = decode(discord_username.lower())
		discord_user_id = message['author']['id']
		discord_message_id = message['id']

		if discord_message_id in to_skip:
			continue
		# If we find a message from the bot and the bot was replying to someone, add that reply to a list of messages to skip over
		if 'message_reference' in message and message['message_reference'] and discord_user_id == config.discord_config.bot_id:
			to_skip.append(message['message_reference']['message_id'])
			continue
		# If the message is from a user with a pending request, skip
		if discord_user_id in pending_requests:
			continue

		body = message['content']
		# If the message is from a user with a completed request, let them know and make sure the role is applied
		if discord_user_id in paired_usernames['discord']:
			reddit_username = None
		else:
			reddit_username = get_username_from_text(body)

		reply_text = ""
		# If we were able to find a reddit username in the message
		if reddit_username is not None and reddit_username:
			redditor = reddit.redditor(reddit_username)
			is_invalid_username = False
			is_suspended = False
			try:
				redditor.id
			except NotFound:
				is_invalid_username = True
			except AttributeError:
				is_suspended = True
			# If the reddit username in question has already been paired:
			if reddit_username in paired_usernames['reddit']:
				reply_text = "Sorry, this Reddit account was already used to pair with a different discord account. Specifically, it is paired to <@" + str(paired_usernames['reddit'][reddit_username]['discord'] + ">.")
			elif is_invalid_username:
				reply_text = "Sorry, but u/" + reddit_username + " was not found. Please check your spelling and try again."
			elif is_suspended:
				reply_text = "Sorry, but u/" + reddit_username + " has been suspended by reddit. I am unable to verify suspended reddit accounts."
			else:
				# Try to send a PM via reddit
				try:
					reply_text = send_reddit_message(reddit_username, discord_username, reddit, time_limit_minutes, pending_requests, discord_user_id, discord_message_id, config.discord_config.server_id)
				# If we fail, tell them to try again later
				except Exception as e:
					error_text = str(e)
					if "RATELIMIT" in error_text:
						if 'minute' in error_text:
							time_to_sleep = int(error_text.split("Take a break for ")[1].split(" minute")[0]) * 60
						else:
							time_to_sleep = int(error_text.split("Take a break for ")[1].split(" second")[0])
						time.sleep(time_to_sleep + 2)
						try:
							reply_text = send_reddit_message(reddit_username, discord_username, reddit, time_limit_minutes, pending_requests, discord_user_id, discord_message_id)
						except Exception as e:
							logger.log("Unable to send a message to u/" + reddit_username + " for discord user " + str(discord_username) + " on community " + config.subreddit_name, e)
							reply_text = "Sorry, I was unable to send a message to that username. Please check your spelling and try again. If you spelled the name correct, it is possible you have chat messages disabled. Please visit https://www.reddit.com/settings/privacy and set `Who can send you chat requests` to `everybody`."
					elif "NOT_WHITELISTED" in error_text:
						reply_text = "Sorry <@" + str(discord_user_id) + ">, I was unable to send a message to you because you have DMs disabled on reddit. Please navigat to https://www.reddit.com/settings/privacy, then click \"Who can send you chat requests\" and enter u/IdentityConfirmer under the \"Always allow chat requests from\" section of the window that appears. Once you enter that username, hit \"Done\" to save your changes, then send another message in this channel to attempt the pairing process again."
					else:
						logger.log("Unable to send a message to u/" + reddit_username + " for discord user " + str(discord_username) + " on community " + config.subreddit_name, e)
						reply_text = "Sorry, <@" + str(discord_user_id) + ">, I was unable to send a message to that username. Please check your spelling and try again."
		elif reddit_username is not None and not reddit_username:
			reply_text = "Sorry, I was unable to detect a reddit username in your message. Please send another message, ensuring that the reddit usernames begin with u/. Thanks!"
		else:
			if discord_user_id in paired_usernames['discord'] and body.strip().lower() in ["remove", "unpair", "delete"] and 'reddit' in paired_usernames['discord'][discord_user_id]:
				reddit_username = paired_usernames['discord'][discord_user_id]['reddit']
				requests.post(request_url + "/remove-username-pairing/", data={'platform1': 'discord', 'platform2': 'reddit', 'username1': discord_user_id, 'username2': reddit_username})
				redditor = config.reddit_object.redditor(reddit_username)
				swap.update_flair(redditor, None, config)
				reply_text = "I have successfully unpaired u/" + reddit_username + " from your discord account. You are now free to redo the pairing process with a new reddit account."
			else:
				reply_text = "Your account has already been verified so I've added the relevant role to your account. Thanks!"
				requests.put(roleURL.format(discord_user_id, config.discord_config.role_id), headers=headers)

		reply_data = {'content': reply_text, 'message_reference': {'message_id': discord_message_id}}
		requests.post(baseURL, headers=headers, data=json.dumps(reply_data))

	# Delete any stale requests
	for discord_user_id, data in pending_requests.items():
		if data['request_timestamp'] + time_limit < time.time():
			reply_text = "<@" + str(discord_user_id) + ">, you have taken too long to complete this process. Please feel free to make a new message and restart the process at any time."
			discord_message_id = discord_user_id
			reply_data = {'content': reply_text, 'message_reference': {'message_id': discord_message_id}}
			requests.post(baseURL, headers=headers, data=json.dumps(reply_data))
			requests.delete(deleteMessageURL.format(config.discord_config.pairing_channel, discord_message_id), headers=headers)
			requests.post(request_url + "/remove-account-pairing-request/", data={"discord_user_id": discord_user_id})

	# Check Reddit for unread replies
	reddit_messages = get_reddit_messages(reddit)
	for reddit_message in reddit_messages:
		try:
			reddit_username = reddit_message.author.name.lower()
		except:
			print("Unable to parse reddit message. Skipping...")
			continue
		for discord_user_id, data in pending_requests.items():
			if reddit_username != data['reddit_username'].lower():
				continue
			if config.discord_config.server_id != data['server_id']:
				continue
			reddit_message.mark_read()
			requests.post(request_url + "/add-username-pairing/", data={'platform1': 'discord', 'username1': discord_user_id, 'platform2': 'reddit', 'username2': data['reddit_username']}).json()
			try:
				reddit_message.reply("Thank you for confirming your identity. Your discord account is now linked to your reddit account.")
			except Exception as e:
				discord.log("After confirming discord/reddit pair identity, I was unable to reply to u/" + data['reddit_username'] + " after they confirmed their identity.", e)
			redditor = config.reddit_object.redditor(reddit_username)
			swap.update_flair(redditor, None, config)
			message_data = {'content': "<@"+discord_user_id+"> -> "+data['reddit_username']}
			requests.post(logBaseURL, headers=headers, data=json.dumps(message_data))
			requests.post(request_url + "/remove-account-pairing-request/", data={"discord_user_id": discord_user_id})


try:
	main(config)
except Exception as e:
	logger.log("Failed to run Discord/pair_discord.py for " + arg_sub_name, e, traceback.format_exc())
