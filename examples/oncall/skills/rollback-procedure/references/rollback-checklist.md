# When not to roll back

- The newest deploy contains a database migration that has already run: escalate instead.
- The errors started before the newest deploy: the deploy is not the cause.
- The service is already on the previous version.
