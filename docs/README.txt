SARA GALLERY — PREMIUM 3D / CLOUD-READY EDITION

WHAT CHANGED
- Sara Gallery wordmark now sits on a visible plum-and-gold background.
- The 3D camera is pulled back so more of the circular gallery and picture frames are visible.
- Hero and interface copy is shorter and cleaner.
- Admin panel has cloud sign-in controls.
- Supabase integration scaffold supports shared product records, public image storage, and live updates for visitors already on the site.
- Product photos uploaded through the cloud-connected admin panel are stored in shared Supabase Storage.

IMPORTANT: SHARED MODE IS NOT ACTIVE UNTIL YOU CONNECT A SUPABASE PROJECT.
The included cloud-config.js intentionally contains placeholders. The app will continue in local-only mode until you fill them in.

SET UP SHARED PRODUCTS (Supabase)
1. Create a Supabase project.
2. Open SQL Editor and run supabase-setup.sql.
3. In Authentication > Users, create the store manager account (email + password).
4. Copy that user's UUID. In SQL Editor run:
   insert into public.admin_users(user_id) values ('PASTE-ADMIN-USER-UUID-HERE');
5. In Project Settings > API, copy the Project URL and anon/public key.
6. Put those two values in cloud-config.js:
   SUPABASE_URL = 'https://YOURPROJECT.supabase.co'
   SUPABASE_ANON_KEY = 'your-anon-public-key'
   Never place the service_role key in this website.
7. Deploy the entire sara-gallery folder to an HTTPS static host. Keep assets/, cloud-config.js, and index.html together.
8. Open the public site. Visitors can read products; only the authenticated user added to admin_users can edit them.
9. Sign in through the Studio admin panel. Uploaded photos go to the shared product-images bucket and are visible to all visitors.

INITIAL PRODUCTS
- The SQL seed creates the 10 products and uses the 9 supplied image files under assets/.
- The first necklace has no photo in the provided assets and is intentionally left without a replacement. Upload its original photo through the admin panel.

SECURITY
- The browser uses only the Supabase anon/public key, protected by Row Level Security.
- Do not use or publish a service_role key in client-side code.
- Use a strong, unique admin password and enable email confirmation / MFA if available.
- The payment gateway is not connected. Do not collect real payments until a secure server-side order and payment flow is implemented and tested.
- eNAMAD must only be displayed after it is officially issued to the legally eligible business owner.

LOCAL MODE
If cloud-config.js is left with placeholders, the app uses IndexedDB on that one browser only. It will NOT sync to other devices or visitors.
