import sys
sys.path.insert(0, '.')
import requests
import argparse
import swap

request_url = "http://0.0.0.0:8000"


def main(sub_name, platform, username, indexes=""):
	sub_config, reddit, sub = swap.create_reddit_and_sub(sub_name.lower())

	db = requests.get(request_url+"/get-sub-db/", data={'sub': sub_config.subreddit_name}).json()

	if not indexes:
		i = 0
		if 'legacy_count' in db[platform.lower()][username.lower()]:
			for _ in range(db[platform.lower()][username.lower()]['legacy_count']):
				print(str(i) + ") LEGACY TRADE")
				i += 1
		for trade in db[platform.lower()][username.lower()]['transactions']:
			print(str(i) + ") " + trade['partner'] + " - " + trade['post_id'] + " - " + trade['comment_id'])
			i += 1

		indexes = input("Please select the index you wish to remove:\n>> ")

	cleaned_indexes = []
	for index in indexes.split(",")[::-1]:
		if '-' not in index:
			cleaned_indexes.append(int(index))
		else:
			start = int(index.split("-")[0])
			end = int(index.split("-")[1])
			for i in range(start, end+1):
				cleaned_indexes.append(i)
	user_data = []
	i = 0
	if 'legacy_count' in db[platform.lower()][username.lower()]:
		for _ in range(db[platform.lower()][username.lower()]['legacy_count']):
			if i in cleaned_indexes:
				user_data.append({'post_id': "LEGACY TRADE"})
			i += 1
	for trade in db[platform.lower()][username.lower()]['transactions']:
		if i in cleaned_indexes:
			user_data.append(trade)
		i += 1

	requests.post(request_url + "/remove-swap/", json={'sub_name': sub_name.lower(), 'platform': platform.lower(), 'username': username.lower(), 'transaction_data': user_data})

	if platform.lower() == 'reddit':
		swap.update_flair(reddit.redditor(username.lower()), None, sub_config)
	# TODO: Update this to work for all platforms. Discord should be rolled back as well.


if __name__ == '__main__':
	parser = argparse.ArgumentParser()
	parser.add_argument('sub_name', metavar='C', type=str)
	parser.add_argument('platform', metavar='C', type=str)
	parser.add_argument('username', metavar='C', type=str)
	args = parser.parse_args()

	main(args.sub_name, args.platform, args.username)
