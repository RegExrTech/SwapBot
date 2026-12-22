import json
import praw
import sys
sys.path.insert(0, '.')
import Config
import swap

import argparse
from collections import defaultdict
import time
import re
import requests

# modify here
ids = set([])
authors = set([x.lower() for x in ["wubbalubba--dubdub"]])

request_url = "http://0.0.0.0:8000"

PLATFORM = "reddit"

def GetUsersFromCSV(sub):
	d = {}
	fname = "data.csv"
	f = open(fname, "r")
	lines = f.read().splitlines()
	f.close()
	for line in lines[1:]:
		elems = line.split(",")
		user = elems[3].strip().lower()
		if 'u/' in user:
			user = user.split("u/")[1]
		rating = elems[4].strip()
		if int(rating) >= 4:
			if user not in d:
				d[user] = 0
			d[user] += 1
	for user in d.keys():
		d[user] = ["LEGACY TRADE"]*d[user]
	return d

def GetUsersFromCss(sub):
	count = 0
#	d = defaultdict(lambda: [])
	d = defaultdict(lambda: [])
	mapping = {'i-1': 1, 'i-3': 3, 'i-15': 15, 'i-10': 10, 'i-11': 11, 'i-2': 2, 'i-4': 4, 'i-6': 6, 'i-14': 14, 'i-5': 5, 'i-9': 9}
	# {u'flair_css_class': u'i-buy', u'user': Redditor(name='Craig'), u'flair_text': u'Buyer'}
	to_review = []
	for flair in sub.flair():
		username = str(flair['user']).lower()
#		if username in db:
#			continue
#		css = flair['flair_css_class']
#		if css:
#			css = css.strip()
#		if css is None:
#			continue
#		css = css.strip()
		flair_text = flair['flair_text']
		if flair_text is None:
#			print(username + " has no flair text")
			continue
		if flair_text:
			flair_text = flair_text.strip()
		if " | " not in flair_text:
			d[username].append("")
		continue
		user_count = int(flair_text.split(": ")[1])

		for _ in range(user_count):
			d[username].append({'post_id': "LEGACY TRADE"})

		count += 1
		if not count % 100:
			print("Finished adding " + str(count) + " users from the sub flair list")
	print(d.keys())
	return d

def GetIdsFromPushshift(feedback_sub_name):
	print("Grabbing IDs from Pushshift")
	ids = set()
	authors = set()
	count = 0
	after = 0

	r = requests.get("https://api.pushshift.io/reddit/submission/search?subreddit=" + feedback_sub_name + "&after=" + str(after) + "&before=" + str(int(time.time()))  + "&size=100")
	data = r.json()['data']
	while data:
		for item in data:
			count += 1
			authors.add(str(item['author']).lower())

			item_time = 0
			if 'retrieved_on' in item:
				item_time = item['retrieved_on']
			if not 'retrieved_on' in item and 'created_utc' in item:
				item_time = item['created_utc']
			if item_time > after:
				after = item_time

			if 'id' in item:
				ids.add(item['id'])

			if 'selftext' in item:
				match = re.compile("r/" + feedback_sub_name + "/comments/(.*?)/")
				found = match.findall(item['selftext'].lower())
				for id_found in found:
					ids.add(id_found)

			if (count % 50 == 0):
				print("Total IDs Found: " + str(len(ids)))
				print("Current Date: " + time.strftime('%m/%d/%Y %H:%M:%S',  time.gmtime(after)))

		time.sleep(1)
		r = requests.get("https://api.pushshift.io/reddit/submission/search?subreddit=" + feedback_sub_name + "&after=" + str(after) + "&before=" + str(int(time.time()))  + "&size=100")
		data = r.json()['data']
	return ids, authors


def GetIdsFromUsername(author_name, reddit, ids):
	user = reddit.redditor(author_name)
	submissions = user.submissions.new(limit=None)
	for submission in submissions:
	    ids.add(submission.id)

def GetIdsFromReddit(sub, authors, ids):
#	print("Grabbing IDs from Reddit")
	if not authors:
		raise ValueError("No input authors were given when getting Ids from reddit.")
#	submission_count = 0
#	for submission in sub.new(limit=0):
#		ids.add(submission.id)
#		authors.add(str(submission.author).lower())
#		if sub.display_name.lower() == 'watchexchangefeedback':
#			match = re.compile("\/*u\/([A-Za-z0-9_-]+)")
#			found = match.findall(submission.title)
#			if found:
#				authors.add(str(found[0]).lower())
#		submission_count += 1
#		if submission_count % 50 == 0:
#			print("Finished checking " + str(submission_count) + " search results from reddit.")

	author_count = 0
	for author in authors:
		author_count += 1
		time.sleep(0.5)
		for submission in sub.search("author:"+author):
			ids.add(submission.id)
		if sub.display_name.lower() == 'watchexchangefeedback':
			for submission in sub.search(author):
				ids.add(submission.id)
		if author_count % 10 == 0:
			print("Finished checking " + str(author_count) + " out of " + str(len(authors))  + " authors from reddit.")
#	print("Found a total of " + str(len(ids)) + " post ids.")
#	print(ids)

def GetUserCountsYGOFeedback(authors, ids, sub_config):
	print("Getting user counts from Reddit")
	reddit = sub_config.reddit_object
	d = defaultdict(lambda: [])

	count = 0
	ids_length = len(ids)
	for id in ids:
		count += 1
		if count%100==0:
			print(json.dumps(d))
			print("Checking " + str(count) + "/" + str(ids_length))
		time.sleep(0.5)
		try:
			submission = reddit.submission(id=id)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			submission = reddit.submission(id=id)
		try:
			author = str(submission.author).lower()
		except:
			print("Unable to get author from: " + str(id))
			continue
		comment_list = submission.comments
		try:
			comment_list.replace_more(limit=None)
		except:
			print("Unable to replace comments in the comment list.")
			continue
		for comment in comment_list:
			try:
				body = comment.body
			except:
				print("unable to get body from a comment on " + str(submission.permalink))
				continue
			if not comment.author:
				continue
			potential_author_two = comment.author.name.lower()

#			if "+1" in body or "+2" in body:
			d[author.lower()].append({'post_id': submission.id, 'comment_id': comment.id, 'partner': potential_author_two.lower(), 'timestamp': comment.created_utc})
	return d

def GetUserCountsGCXRep(authors, ids, sub_config):
#	print("Getting user counts from Reddit")
	reddit = sub_config.reddit_object
	d = defaultdict(lambda: [])

	count = 0
	ids_length = len(ids)
	for id in ids:
		count += 1
#		if count%100==0:
#			print(json.dumps(d))
#			print("Checking " + str(count) + "/" + str(ids_length))
		time.sleep(0.5)
		try:
			submission = reddit.submission(id=id)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			submission = reddit.submission(id=id)
		try:
			author = str(submission.author).lower()
		except:
			print("Unable to get author from: " + str(id))
			continue
		comment_list = submission.comments
		try:
			comment_list.replace_more(limit=None)
		except:
			continue
		for comment in comment_list:
			correct_reply = None
			try:
				body = comment.body
			except:
				print("unable to get body from a comment on " + str(submission.permalink))
				continue
			potential_author_two = swap.get_username_from_text(body, [author])
			if potential_author_two:
				potential_author_two = potential_author_two.split("/")[1].lower()
			else:
				continue
			replies = comment.replies
			try:
				replies.replace_more(limit=None)
			except:
				continue
			for reply in replies:
				try:
					found_author_name = str(reply.author).lower()
				except:
					found_author_name = ""
					print(str(submission.permalink) + " found a comment without an author, so skipping it...")
				if found_author_name == potential_author_two:
					correct_reply = reply
					break
			if correct_reply:
				d[author].append({'post_id': submission.id, 'comment_id': comment.id, 'partner': potential_author_two, 'timestamp': correct_reply.created_utc})
	return d


def GetUserCountsFromMegaThreads(ids, sub_config):
	reddit = sub_config.reddit_object
	d = defaultdict(lambda: [])
	count = 0
	for id in ids:
		count += 1
		print("Parsing thread number " + str(count) + " out of " + str(len(ids)))
		time.sleep(0.5)
		try:
			submission = reddit.submission(id=id)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			submission = reddit.submission(id=id)
		submission.comments.replace_more(limit=None)
		for top_level_comment in submission.comments:
			text = swap.get_comment_text(top_level_comment)
			partner = swap.get_username_from_text(text, [str(top_level_comment.author).lower()])[2:]
			reply = swap.find_correct_reply(top_level_comment, top_level_comment.author, "u/"+partner, submission)
			if reply:
				author1 = str(top_level_comment.author).lower()
				author2 = partner
				d[author1].append({'post_id': id, 'comment_id': top_level_comment.id, 'timestamp': reply.created_utc, 'partner': author2})
				d[author2].append({'post_id': id, 'comment_id': top_level_comment.id, 'timestamp': reply.created_utc, 'partner': author1})
	return d


def GetUserCountsFromLabubu(ids, sub_config):
	reddit = sub_config.reddit_object
	d = defaultdict(lambda: [])
	count = 0
	for id in ids:
		count += 1
		print("Parsing thread number " + str(count) + " out of " + str(len(ids)))
		time.sleep(0.5)
		try:
			submission = reddit.submission(id=id)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			submission = reddit.submission(id=id)
#		submission.comments.replace_more(limit=None)
#		for top_level_comment in submission.comments:
		for top_level_comment in [reddit.comment(id=id) for id in ['mt4fjtn']]:
			text = swap.get_comment_text(top_level_comment)
			if not top_level_comment.author:
				continue
			author1 = top_level_comment.author.name.lower()
			comment_author_name = text.lower().strip().split("u/")[-1].split('@')[-1]
#			if comment_author_name != author1:
#				continue
			try:
				top_level_comment.refresh()
			except:
				time.sleep(10)
				top_level_comment.refresh()
			top_level_comment.replies.replace_more(limit=None)
			for reply in top_level_comment.replies:
				if not reply.author:
					continue
				author2 = reply.author.name.lower()
				d[author1].append({'post_id': id, 'comment_id': top_level_comment.id, 'timestamp': reply.created_utc, 'partner': author2})
				d[author2].append({'post_id': id, 'comment_id': top_level_comment.id, 'timestamp': reply.created_utc, 'partner': author1})
	return d


def GetUserCountsWatchExchangeFeedback(authors, ids, sub_config):
	print("Getting user counts from Reddit")
	reddit = sub_config.reddit_object
	d = defaultdict(lambda: [])

	count = 0
	for id in ids:
		time.sleep(0.5)
		try:
			submission = reddit.submission(id=id)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			submission = reddit.submission(id=id)
		try:
			author = str(submission.author).lower()
		except Exception as e:
			print("Unable to get author fom submission id " + id + " with error " + str(e))
		author2 = ""
		match = re.compile("\/*u\/([A-Za-z0-9_-]+)")
		found = match.findall(submission.title.lower())
		if found:
			author2 = found[0]
		else:
			for word in submission.title.lower().split(" "):
				if word in authors:
					author2 = word
					break
		# Not able to find a author in the title
		if not author2:
			continue
		if any(word in ["avoid", "bad", "difficult", "can't", "misrepresent", "waste", "scammer", "negative"] for word in submission.title.lower().split(" ")):
			# Negative Feedback
			continue
#		for comment in submission.comments:
#			giver = str(comment.author).lower()
#			comment_text = comment.body
#			while(" " in comment_text):
#				comment_text = comment_text.replace(" ", "")
#			for i in range(10):
#				comment_text = comment_text.replace(str(i), "1")
#			comment_text = comment_text.replace("1+", "+1")
#			if "+1" in comment_text:
#				d[author].append(giver + " - https://www.reddit.com" + str(comment.permalink))
		try:
#			d[author.lower()].append({'post_id': submission.id, 'comment_id': "", 'partner': author2.lower(), 'timestamp': submission.created_utc})
			d[author2.lower()].append({'post_id': submission.id, 'comment_id': "", 'partner': author.lower(), 'timestamp': submission.created_utc})
		except Exception as e:
			print("Error encoding some text: ")
			try:
				print(author.lower())
				print(author2.lower())
				print(submission.permalink)
			except:
				print("Cant manage to print anything...")
		count += 1
		if count % 50 == 0:
			print("Finished looking at submission number " + str(count) + " out of " + str(len(ids)) + " submissions.")


	total_confirmations = sum([len(d[author]) for author in d])
	total_users = len(d.keys())
	print("Found " + str(total_confirmations) + " confirmations across " + str(total_users) + " total users.")
	print(d)
	return d

def UpdateDatabase(sub_name, users_to_confirmations):
	print("Updating Database for all users...")
	requests.post(request_url + "/add-batch-swap/", json={'sub_name': sub_name, 'platform': PLATFORM, 'user_data': users_to_confirmations})

def UpdateFlairs(sub, sub_config, users):
	print("Updating flair for all users...")
	reddit = sub_config.reddit_object
	count = 0
	for user in users:
		if not user:
			continue
		swap_count = str(swap.get_swap_count(user, [sub_config.subreddit_name], 'reddit'))
		user = reddit.redditor(user)
		try:
			swap.update_flair(user, None, sub_config)
		except Exception as e:
			print("Found exception " + str(e) + "\n    Sleeping for 20 seconds...")
			time.sleep(20)
			try:
				swap.update_flair(user, None, sub_config)
			except Exception as e:
				print("Unable to assign flair to " + str(user) + ":\n    " + str(e))
		time.sleep(0.5)
		count += 1
		if count % 25 == 0:
			print("Finished assigning flair for " + str(count) + " users out of " + str(len(users)) + " users.")

def GetUsersFromTempFile(reddit):
	d = {}
	f = open("temp.txt", "r")
	lines = f.read().splitlines()
	f.close()
	for line in lines:
		items = line.split(" ")
		user = items[0].lower().split("/")[1]
		confirms = items[1:]
		for confirm in confirms:
			post_id = confirm.split("/")[6]
			post = reddit.submission(id=post_id)
			if not post.author:
				continue
			user_2 = post.author.name.lower()
			timestamp = post.created_utc
			if user not in d:
				d[user] = []
			if user_2 not in d:
				d[user_2] = []
			d[user].append({'post_id': post_id, 'comment_id': "", 'timestamp': post.created_utc, 'partner': user_2})
			d[user_2].append({'post_id': post_id, 'comment_id': "", 'timestamp': post.created_utc, 'partner': user})
	return d


def main():
	parser = argparse.ArgumentParser()
	parser.add_argument('sub_name', metavar='C', type=str)
	args = parser.parse_args()
	sub_name = args.sub_name.lower()

	if sub_name == "watchexchange":
		feedback_sub_name = "watchexchangefeedback"
	elif sub_name == "giftcardexchange":
		feedback_sub_name = "gcxrep"
	elif sub_name == "gamesale":
		feedback_sub_name = "mushroomkingdom"
	elif sub_name == "cash4cash":
		feedback_sub_name = "c4crep"
	elif sub_name == "ygomarketplace":
		feedback_sub_name = "ygofeedback"
	else:
		feedback_sub_name = sub_name

	sub_config = Config.Config(sub_name)
	reddit = sub_config.reddit_object
	sub = sub_config.subreddit_object
	feedback_sub = reddit.subreddit(feedback_sub_name)

	print("sub_name: " + sub_name)
	print("feedback_sub_name: " + feedback_sub_name)

#	GetUsersFromCss(sub)

	## Use this for backfilling from feedback subs
	#ids, authors = GetIdsFromPushshift(feedback_sub_name)

	#if sub_name == "giftcardexchange":
	#	authors = GetUsersFromCss(sub)

	if sub_name == "gamesale":
		GetIdsFromUsername('CompletedTradeThread'.lower(), reddit, ids)
	elif sub_name in ["giftcardexchange", "watchexchange", "ygomarketplace"]:
		GetIdsFromReddit(feedback_sub, authors, ids)


	if sub_name == "watchexchange":
		users_to_confirmations = GetUserCountsWatchExchangeFeedback(authors, ids, sub_config)
	elif sub_name in ["giftcardexchange", "cash4cash"]:
		users_to_confirmations = GetUserCountsGCXRep(authors, ids, sub_config)
	elif sub_name == "ygomarketplace":
		users_to_confirmations = GetUserCountsYGOFeedback(authors, ids, sub_config)
	elif sub_name in ["appleswap", "animalcrossingamiibos", "synths4sale"]:
		users_to_confirmations = GetUserCountsFromMegaThreads(ids, sub_config)
	elif sub_name in ["snackexchange", "airsoftmarketcanada", "watchexchangecanada", "legomarket", "legotrade", "mangaswap", "comblocmarket2", "lorcanatcgtrades"]:
		users_to_confirmations = GetUsersFromCss(sub)
	elif sub_name == 'indiathriftcorner':
		users_to_confirmations = GetUsersFromTempFile(reddit)
	elif sub_name == "labubuswap":
		users_to_confirmations = GetUserCountsFromLabubu(['1kaw6ty'], sub_config)
	else:
		users_to_confirmations = {}

	print(users_to_confirmations)

	UpdateDatabase(sub_config.subreddit_name, users_to_confirmations)
	UpdateFlairs(sub, sub_config, users_to_confirmations.keys())

if __name__ == '__main__':
	main()
