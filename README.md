# Development Workflow

## Branches

- `main` — production. Protected; only the repository owner merges into it.
- `develop` — shared integration branch.
- `feature/<name>` — work for one feature or fix.

## Local setup

Ask the owner for the dev `.env` values (the file is gitignored). They must point to the dev Supabase project.

```bash
npm install
npm run dev        # http://localhost:3000
```

Do not commit `.env` or point local development at production.

## Working on a feature

1. Start from the latest `develop`:

   ```bash
   git checkout develop
   git pull origin develop
   git checkout -b feature/my-feature
   ```

2. Build and test locally against the dev Supabase project.

3. Commit and push your branch:

   ```bash
   git add .
   git commit -m "Describe the change"
   git push -u origin feature/my-feature
   ```

4. Open a pull request on GitHub: **base `develop` ← compare `feature/my-feature`**.

5. Review the change. Since we use localhost, a reviewer can check the branch locally and run `npm run dev`.

6. Merge the pull request into `develop`. Do not push directly to `develop`.

Keep your feature branch current by merging `develop` into it when needed.

## Database and edge function changes

- Put schema changes in `supabase/sql/` as SQL files and commit them with the code.
- Apply schema changes to the dev Supabase project.
- Deploy changed edge functions to the dev project.
- Coordinate schema changes: everyone shares the same dev database.

## Releasing

1. Merge all finished features into `develop` and test locally.
2. Apply the final SQL and deploy changed edge functions to production.
3. The owner opens and merges a pull request from `develop` into `main`.
4. Merging into `main` deploys the frontend to production through Vercel.
