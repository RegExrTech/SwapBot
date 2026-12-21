import sys
sys.path.insert(0, '.')
from swap import update_single_user_flair, get_swap_count, create_reddit_and_sub, update_flair
import requests
import argparse
import praw
import time
import datetime
sys.path.insert(0, 'tools')
import backfill

request_url = "http://0.0.0.0:8000"

def main(keys, sub_name):
	platform = 'reddit'
	sub_config, reddit, sub = create_reddit_and_sub(sub_name.lower())

	mods = [str(x).lower() for x in sub.moderator()]

	db = requests.get(request_url+"/get-sub-db/", data={'sub': sub_config.subreddit_name}).json()
	if platform not in db:
		db[platform] = {}

	if not keys:
		#keys = list(db[platform].keys())
		#keys = list(requests.get(request_url+"/get-sub-db/", data={'sub': 'legotrade'}).json()[platform].keys())
		#keys = keys[284:]
		#keys = list(backfill.GetUsersFromCss(sub_config.subreddit_object).keys())
		#keys = mods
		keys = [x.lower() for x in ['teogeorgiou']]
		#keys = list(db[platform].keys()) + list(requests.get(request_url+"/get-sub-db/", data={'sub': 'sanpedrocactusforsale'}).json()[platform].keys())

	keys = list(set(keys))
	keys.sort()

	print("Running over " + str(len(keys)) + " users.")
	unassigned_users = []
	for i in range(len(keys)):
		user = keys[i].lower()
		if user not in db[platform]:
			db[platform][user] = []
		count = str(get_swap_count(user, [sub_config.subreddit_name] + sub_config.gets_flair_from, platform))
		try:
			print(str(i) + ") Updating user " + user)
		except Exception as e:
			print(e)
			continue
		try:
			redditor = reddit.redditor(user)
			age = datetime.timedelta(seconds=(time.time() - redditor.created_utc)).days
			update_flair(redditor, None, sub_config)
#			flair = update_single_user_flair(sub, sub_config, str(redditor), count, unassigned_users, age)
			time.sleep(0.5)
		except:
			time.sleep(20)
			try:
				redditor = reddit.redditor(user)
				age = datetime.timedelta(seconds=(time.time() - redditor.created_utc)).days
#				update_flair(redditor, None, sub_config)
				flair = update_single_user_flair(sub, sub_config, str(redditor), count, unassigned_users, age, mods=mods)
				print(flair)
				time.sleep(0.5)
			except Exception as e:
				print("    Unable to update flair for " + user + " with error " + str(e))
				unassigned_users.append(user)


	if unassigned_users:
		print("The following users did not get their flair updated:\n  " + "\n  ".join(unassigned_users))


if __name__ == '__main__':
	parser = argparse.ArgumentParser()
	parser.add_argument('sub_name', metavar='C', type=str)
	args = parser.parse_args()

	main(keys, args.sub_name.lower())
