# Migrating from Lidify to soundspan

This guide moves an existing Lidify server to soundspan, with its accounts,
playlists, likes, play history and analyzed library. Your music files stay where
they are.

## Before you start

> **Warning:** Do not point soundspan at your only copy of the Lidify data. Follow
> the steps in order and keep the backup until you have used soundspan for a while.

> **Warning:** A new soundspan installation starts with an empty database. If you
> skip the step that moves the database, soundspan runs but your library data is
> missing.

**Supported versions:** Lidify 1.0.0 to 1.4.3. You do not need to update Lidify first.

**Not supported:** Kima, which is the name of Lidify from version 1.5.0. Its
database has changes that soundspan does not know.

**Which path to follow:**

| How you run Lidify | Follow |
| --- | --- |
| One container (`chevron7locked/lidify`), started with `docker run` or Compose | [Path A](#path-a-all-in-one-container) |
| The `docker-compose.yml` of the Lidify repository, with separate `backend` and `postgres` services | [Path B](#path-b-split-stack) |
| Helm, with a chart that keeps PostgreSQL in its own pod | [Path C](#path-c-helm) |

Do not switch between one container and separate containers during the migration.

### What does not move

- **Browser settings.** The player layout and the volume start fresh. Everyone must sign in again.
- **The job queue.** Downloads and analysis jobs that were waiting in Lidify are lost. soundspan finds unfinished analysis again by itself.
- **The mobile app.** Use the web app or a [Subsonic client](SUBSONIC_CLIENTS.md) instead.

### Check the encryption key

Lidify encrypts stored passwords, API keys and 2FA secrets with
`SETTINGS_ENCRYPTION_KEY`. soundspan can read them only with the same key. It
refuses a key that is empty, shorter than 32 characters, or the published default
`default-encryption-key-change-me`.

- **Path A:** nothing to do. Lidify created a good key and kept it in its data volume. The key moves with the data.
- **Path B and Path C:** look up the key in the Lidify `.env` file or Secret.

> **Warning:** If soundspan cannot use your key, turn off 2FA for every account in
> Lidify before you make the backup. Otherwise those accounts cannot sign in to
> soundspan. You must also enter the integration passwords and API keys again
> after the migration.

## Path A: All-in-One container

The commands assume that the Lidify container is named `lidify`. Run them from the
root of the soundspan repository.

1. Create `.env` in the soundspan folder. Use your own music path. The path must be the one that Lidify uses:

   ```bash
   echo 'MUSIC_PATH=/path/to/your/music' >> .env
   ```

   Do not copy the Lidify `.env`. Do not set `SESSION_SECRET` or `SETTINGS_ENCRYPTION_KEY`. soundspan takes both from the Lidify data.

2. Stop Lidify. The long timeout lets its database shut down cleanly:

   ```bash
   docker stop -t 60 lidify
   ```

3. Find the Lidify data. The result is a volume name or a folder:

   ```bash
   LIDIFY_DATA="$(docker inspect lidify --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}')"
   echo "$LIDIFY_DATA"
   ```

   Stop here if the result is empty.

4. Copy the data into the soundspan volume and rename the database. This command only reads the Lidify data. It stops if the soundspan volume already has a database:

   ```bash
   docker compose -f docker-compose.aio.yml run --rm --no-deps \
     -v "$LIDIFY_DATA":/lidify:ro --entrypoint bash soundspan -ec '
       if [ -e /data/postgres/PG_VERSION ]; then
         echo "ERROR: the soundspan volume already has a database." >&2
         exit 1
       fi
       for item in postgres secrets cache; do
         if [ -e "/lidify/$item" ]; then cp -a "/lidify/$item" /data/; fi
       done
       chown -R postgres:postgres /data/postgres /run/postgresql
       pg=/usr/lib/postgresql/16/bin
       gosu postgres $pg/pg_ctl -D /data/postgres -o "-c listen_addresses=" -w start
       gosu postgres psql -v ON_ERROR_STOP=1 -d postgres \
         -c "ALTER DATABASE lidify RENAME TO soundspan" \
         -c "ALTER ROLE lidify RENAME TO soundspan"
       gosu postgres $pg/pg_ctl -D /data/postgres -w stop'
   ```

   The output must show `ALTER DATABASE`, `ALTER ROLE` and `server stopped`. If it does not, do not start soundspan. The Lidify data is unchanged, so you can start Lidify again. To repeat this step, use a fresh volume as in [If the library is empty](#if-the-library-is-empty).

5. Start soundspan. The first start updates the database:

   ```bash
   docker compose -f docker-compose.aio.yml up -d
   ```

6. Continue with [After the migration](#after-the-migration).

The stopped `lidify` container and its data are your backup of the database. Keep
both until you are sure that you do not need them. They do not contain your music.

## Path B: Split stack

The commands assume that both repositories are next to each other. Run them from
the root of the soundspan repository, in one terminal.

### 1. Back up Lidify

1. Set the folders:

   ```bash
   LIDIFY_ROOT=../lidify
   BACKUP_DIR="$HOME/lidify-backup"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   ```

2. Copy the settings file:

   ```bash
   cp "$LIDIFY_ROOT/.env" "$BACKUP_DIR/lidify.env"
   ```

3. Stop the Lidify services that write to the database. Add `audio-analyzer-clap` to the end of the command if your Compose file has it:

   ```bash
   docker compose -f "$LIDIFY_ROOT/docker-compose.yml" stop frontend backend audio-analyzer
   ```

4. Save the database. PostgreSQL must still run:

   ```bash
   docker compose -f "$LIDIFY_ROOT/docker-compose.yml" exec -T postgres \
     sh -c 'pg_dump --no-owner --no-acl -U "$POSTGRES_USER" "$POSTGRES_DB"' \
     > "$BACKUP_DIR/lidify.sql"
   ```

5. Check that the backup is complete. The command must print `PostgreSQL database dump complete`:

   ```bash
   grep -o 'PostgreSQL database dump complete' "$BACKUP_DIR/lidify.sql"
   ```

   > **Warning:** Do not continue without this line.

6. Save the cover images:

   ```bash
   docker compose -f "$LIDIFY_ROOT/docker-compose.yml" cp backend:/app/cache/covers "$BACKUP_DIR/covers"
   ```

   If the command says that the folder does not exist, Lidify stored no images. Skip the image step in part 3 too.

7. Stop the Lidify database and Redis:

   ```bash
   docker compose -f "$LIDIFY_ROOT/docker-compose.yml" stop postgres redis
   ```

   > **Warning:** Do not use `down -v`. It deletes the Lidify database.

   Lidarr, Prowlarr, qBittorrent and SABnzbd in the same Compose file keep running. soundspan does not share their Docker network, so part 2 below sets an address that works from outside.

### 2. Create the soundspan settings

> **Warning:** These steps are for a new soundspan folder. If the folder already has
> a file `.env`, stop. The commands below would remove the passwords of that
> installation.

1. Copy the Lidify settings:

   ```bash
   if [ -e .env ]; then echo "STOP: .env already exists"; else cp "$BACKUP_DIR/lidify.env" .env && echo "Copied"; fi
   ```

   Continue only if the command prints `Copied`.

2. Remove the values that do not fit soundspan. `DATABASE_URL` from the Lidify example file points at the wrong address, and soundspan would use it:

   ```bash
   sed -i -E '/^(DATABASE_URL|REDIS_URL|VERSION|DOCKERHUB_USERNAME|INTERNAL_API_SECRET|POSTGRES_USER|POSTGRES_PASSWORD|POSTGRES_DB)=/d' .env
   ```

3. Rename the callback address for Lidarr:

   ```bash
   sed -i 's/^LIDIFY_CALLBACK_URL=/SOUNDSPAN_CALLBACK_URL=/' .env
   ```

   If you use Lidarr, open `.env` and set this value to an address that Lidarr can reach, for example `SOUNDSPAN_CALLBACK_URL=http://192.168.1.20:3006`. The old value `http://backend:3006` does not work from the Lidify network.

4. Create the new passwords. The soundspan database is new, so it does not need the old password:

   ```bash
   printf '\nPOSTGRES_PASSWORD=%s\nINTERNAL_API_SECRET=%s\n' "$(openssl rand -base64 32)" "$(openssl rand -base64 32)" >> .env
   ```

5. Open `.env` and check `MUSIC_PATH`. It must be a full path that starts with `/`. If it is missing or starts with `./`, Lidify used a folder inside its own repository. Replace the value with the full path of that folder. This command shows it:

   ```bash
   docker inspect lidify_backend --format '{{range .Mounts}}{{if eq .Destination "/music"}}{{.Source}}{{end}}{{end}}'
   ```

6. In the same file, check `SESSION_SECRET` and `SETTINGS_ENCRYPTION_KEY`. Both need at least 32 characters. Keep a good encryption key as it is. Create a missing or short value with `openssl rand -base64 32`.

### 3. Restore the database

> **Warning:** Do this before you start the soundspan backend. The backend creates
> its own empty tables, and the restore then fails.

1. Start only the database:

   ```bash
   docker compose up -d --wait postgres
   ```

2. Restore the backup. It is restored completely or not at all:

   ```bash
   docker compose exec -T postgres \
     sh -c 'psql -q -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     < "$BACKUP_DIR/lidify.sql" > /dev/null && echo "Restore complete"
   ```

   The command must print `Restore complete`. An error such as `type "AlbumLocation" already exists` means that the soundspan database is not empty.

3. Copy the cover images. The first run builds the backend image and takes a few minutes:

   ```bash
   docker compose run --rm --no-deps -v "$(realpath "$BACKUP_DIR")/covers":/covers:ro \
     --entrypoint sh backend -ec 'mkdir -p /app/cache/covers; cp -R /covers/. /app/cache/covers/'
   ```

4. Start soundspan. The first start updates the database:

   ```bash
   docker compose up -d --build
   ```

5. Continue with [After the migration](#after-the-migration).

## Path C: Helm

> **Warning:** Do not run `helm upgrade` with the soundspan chart on your Lidify
> release. The chart can start PostgreSQL in a different folder of the same volume,
> or create a new encryption key. Install soundspan as a new release instead.

> **Warning:** This path was checked against the chart, but not on a cluster. Try it
> with a copy of the database first.

The commands use the namespace of Lidify and the release name `soundspan`. Replace
the parts in angle brackets.

1. Stop the Lidify backend and its analyzers, so that nothing changes during the backup:

   ```bash
   kubectl -n <namespace> scale deployment <lidify-backend> <lidify-analyzers> --replicas=0
   ```

2. Save the database. Use the database user and name of your Lidify release. The defaults of Lidify are `lidifydb` and `lidify`:

   ```bash
   kubectl -n <namespace> exec <lidify-postgres-pod> -- \
     pg_dump --no-owner --no-acl -U <user> <database> > lidify.sql
   ```

3. Check the backup. Do not continue unless this command prints `PostgreSQL database dump complete`:

   ```bash
   grep -o 'PostgreSQL database dump complete' lidify.sql
   ```

4. Create the file `lidify-migration.yaml`. It holds a secret, so do not commit it:

   ```yaml
   deploymentMode: individual
   backend:
     replicas: 0 # Keeps the database empty until the restore
   music:
     persistence:
       existingClaim: <claim-with-your-music>
   secrets:
     settingsEncryptionKey: "<SETTINGS_ENCRYPTION_KEY of Lidify>"
   ```

   Leave the key out if soundspan [cannot use it](#check-the-encryption-key).

5. Install soundspan without a running backend:

   ```bash
   helm install soundspan ./charts/soundspan --namespace <namespace> -f lidify-migration.yaml
   ```

6. Wait for the database, then restore the backup. The command must print `Restore complete`:

   ```bash
   kubectl -n <namespace> rollout status deployment/soundspan-postgresql
   kubectl -n <namespace> exec -i deployment/soundspan-postgresql -- \
     sh -c 'psql -q -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     < lidify.sql > /dev/null && echo "Restore complete"
   ```

7. Start the backend. Use the same file again in every later upgrade, without `replicas: 0`:

   ```bash
   helm upgrade soundspan ./charts/soundspan --namespace <namespace> -f lidify-migration.yaml --set backend.replicas=1
   ```

This path does not move the cover images that Lidify stored.

## After the migration

1. Check that soundspan runs:

   ```bash
   curl -fsS http://127.0.0.1:3030/api/webhooks/lidarr/verify
   ```

   The reply contains `"service":"soundspan"`. Use your own port if you changed it. With Helm, run `kubectl -n <namespace> port-forward service/soundspan-frontend 3030:3030` in a second terminal first.

2. Sign in with your Lidify account. Check that your playlists and the number of songs are right.
3. If the encryption key changed, enter all integration passwords and API keys again.
4. If you use Lidarr, open the Lidarr settings on the Admin page. Replace an address such as `http://lidarr:8686` with one that soundspan can reach, for example `http://192.168.1.20:8686`. Save the settings, even if nothing changed. This updates the address of the webhook in Lidarr. soundspan rejects webhook calls without a secret: see [Configure the Lidarr webhook secret](UPGRADING_TO_2.0.0.md#7-configure-the-lidarr-webhook-secret).
5. Point mobile apps at the soundspan address. See [Subsonic clients](SUBSONIC_CLIENTS.md).

### If the library is empty

soundspan did not get the Lidify database. Do not create accounts. The Lidify data
is still complete.

- **Path A:** stop soundspan with `docker compose -f docker-compose.aio.yml down`. Add `SOUNDSPAN_AIO_DATA_VOLUME=soundspan_data_migrated` to `.env` to use a fresh volume. Then repeat steps 3 to 5.
- **Path B:** stop soundspan with `docker compose stop` and start only the database, as in [step 3](#3-restore-the-database). Replace the empty database with the command below. Then restore the backup.

  > **Warning:** This command deletes the soundspan database. Use it only when that database holds nothing that you need.

  ```bash
  docker compose exec -T postgres \
    sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
  ```

## Going back to Lidify

The migration does not change the Lidify database. Everything you did in soundspan
since then is missing in Lidify.

> **Warning:** Both servers use the same music files. A song that you deleted in
> soundspan is gone in Lidify too. Going back does not restore it.

1. Stop soundspan. Use the Compose file of your path:

   ```bash
   docker compose -f docker-compose.aio.yml down
   ```

   ```bash
   docker compose down
   ```

2. Start Lidify again. For Path A:

   ```bash
   docker start lidify
   ```

   For Path B:

   ```bash
   docker compose -f ../lidify/docker-compose.yml start
   ```

3. If you use Lidarr, save the Lidarr settings in Lidify again.

For Path C, scale the backend of soundspan to 0 and the Lidify deployments back
to 1.
