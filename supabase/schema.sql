-- المجلس: قاعدة البيانات وقواعد الحماية. غيّر بريد المشرف بآخر الملف ثم شغّله مرة واحدة في SQL Editor.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists app;
revoke all on schema app from public;

create table if not exists public.docs(
  path text primary key check (path ~ '^[A-Za-z0-9_~.:@+-]+(/[A-Za-z0-9_~.:@+-]+)+$' and length(path) < 600),
  coll text generated always as (regexp_replace(path,'/[^/]+$','')) stored,
  data jsonb not null check (jsonb_typeof(data)='object' and octet_length(data::text) < 400000),
  updated timestamptz not null default clock_timestamp());
create index if not exists docs_coll on public.docs(coll);
create index if not exists docs_updated on public.docs(updated);

create table if not exists app.people(uid uuid primary key references auth.users(id) on delete cascade, email text unique not null, owner boolean not null default false);
create unique index if not exists one_owner on app.people(owner) where owner;
create table if not exists app.invites(email text primary key, hash text not null, kind text not null, owner boolean not null default false, tries int not null default 0, expires timestamptz not null);

-- helpers -----------------------------------------------------------------
create or replace function app.get(p text) returns jsonb language sql stable security definer set search_path='' as $$ select data from public.docs where path=p $$;
-- an account that turned on two-step verification must have passed it in this session
create or replace function app.strong() returns boolean language sql stable security definer set search_path='' as $$
  select coalesce(auth.jwt()->>'aal','aal1')='aal2' or not exists(select 1 from auth.mfa_factors f where f.user_id=auth.uid() and f.status::text='verified') $$;
create or replace function app.is_owner() returns boolean language sql stable security definer set search_path='' as $$
  select app.strong() and exists(select 1 from app.people where uid=auth.uid() and owner) $$;
create or replace function app.is_ok() returns boolean language sql stable security definer set search_path='' as $$
  select app.strong() and exists(select 1 from app.people p where p.uid=auth.uid() and (p.owner or (
    coalesce(app.get('access/'||p.uid)->>'s','') <> 'ban' and
    (coalesce(app.get('config/app')->>'approve','false') <> 'true' or app.get('access/'||p.uid)->>'s'='ok')))) $$;
create or replace function app.can_post(c text) returns boolean language sql stable security definer set search_path='' as $$
  select app.is_owner() or (app.is_ok() and coalesce(app.get('config/app')->>'lock','false')<>'true'
    and app.get('access/'||auth.uid())->>'mute' is null
    and case when c like 'dm~%' then position(auth.uid()::text in c)>0 and coalesce(app.get('config/app')->>'dms','true')<>'false'
        else app.get('groups/'||c) is not null and coalesce(app.get('groups/'||c)->>'ro','false')<>'true' end) $$;
create or replace function app.can_read(p text,d jsonb) returns boolean language plpgsql stable security definer set search_path='' as $$
declare s text[]:=string_to_array(p,'/'); me text:=auth.uid()::text;
begin
  if me is null or not app.strong() then return false; end if;
  if s[1]='data' then return s[2]='users' and s[3]=me; end if;
  if s[1] in ('bin','reports') then return app.is_owner() or (s[2]=me and app.is_ok()); end if;
  if p in ('config/app','members/'||me,'access/'||me) then return exists(select 1 from app.people where uid=auth.uid()); end if;
  if s[1]='msgs' and d->>'c' like 'dm~%' and position(me in d->>'c')=0 then return false; end if;
  return app.is_ok();
end $$;
create or replace function app.can_write(p text,d jsonb) returns boolean language plpgsql stable security definer set search_path='' as $$
declare s text[]:=string_to_array(p,'/'); me text:=auth.uid()::text; gone boolean:=coalesce(d->>'del','')='true';
begin
  if me is null or not app.strong() then return false; end if;
  if s[1]='data' then return s[2]='users' and s[3]=me and exists(select 1 from app.people where uid=auth.uid()); end if;
  if s[1]='msgs' then
    if s[2]=me then return (gone and app.is_ok()) or app.can_post(d->>'c'); end if;
    return gone and app.is_owner(); -- the owner may remove, never forge, someone's message
  end if;
  if s[1]='members' then return s[2]=me and exists(select 1 from app.people where uid=auth.uid()); end if;
  if s[1] in ('media','seen','act') then return s[2]=me and app.is_ok(); end if;
  if s[1] in ('stories','plans','bin','reports') then return app.is_owner() or (s[2]=me and app.is_ok() and (s[1]<>'plans' or coalesce(app.get('config/app')->>'plans','true')<>'false')); end if;
  return s[1] in ('config','groups','access') and app.is_owner();
end $$;
create or replace function app.can_delete(p text) returns boolean language sql stable security definer set search_path='' as $$
  select case when split_part(p,'/',1)='data' then split_part(p,'/',3)=auth.uid()::text
    when split_part(p,'/',1) in ('bin','reports') then app.is_owner()
    else app.is_owner() or (app.is_ok() and split_part(p,'/',1) in ('media','stories','plans') and split_part(p,'/',2)=auth.uid()::text) end and app.strong() $$;
revoke all on all functions in schema app from public, anon;
grant usage on schema app to authenticated;
grant execute on function app.can_read(text,jsonb), app.can_write(text,jsonb), app.can_delete(text), app.is_ok(), app.is_owner() to authenticated;

alter table public.docs enable row level security;
revoke all on public.docs from anon, authenticated;
grant select, insert, update, delete on public.docs to authenticated;
drop policy if exists r on public.docs; drop policy if exists i on public.docs; drop policy if exists u on public.docs; drop policy if exists d on public.docs;
create policy r on public.docs for select to authenticated using (app.can_read(path,data));
create policy i on public.docs for insert to authenticated with check (app.can_write(path,data));
create policy u on public.docs for update to authenticated using (app.can_read(path,data)) with check (app.can_write(path,data));
create policy d on public.docs for delete to authenticated using (app.can_delete(path));

-- spam guard: at most 12 new messages per person in 15 seconds
create index if not exists docs_coll_updated on public.docs(coll,updated);
create or replace function app.slow() returns trigger language plpgsql security definer set search_path='' as $$
declare c text:=regexp_replace(new.path,'/[^/]+$','');
begin
  if c ~ '^msgs/[^/]+/m$' and not exists(select 1 from public.docs where path=new.path)
     and (select count(*) from public.docs where coll=c and updated>clock_timestamp()-interval '15 seconds')>=12
  then raise exception 'slow_down' using errcode='54000'; end if;
  return new; end $$;
drop trigger if exists majlis_slow on public.docs;
create trigger majlis_slow before insert on public.docs for each row execute function app.slow();

-- the app's calls (they run as the caller, so every rule above applies) ---
create or replace function app.deep(a jsonb,b jsonb) returns jsonb language plpgsql immutable set search_path='' as $$
declare k text; v jsonb; begin
  if jsonb_typeof(a) is distinct from 'object' or jsonb_typeof(b)<>'object' then return b; end if;
  for k,v in select * from jsonb_each(b) loop a:=jsonb_set(a,array[k],app.deep(a->k,v),true); end loop; return a; end $$;
grant execute on function app.deep(jsonb,jsonb) to authenticated;
create or replace function public.doc_get(p text) returns jsonb language sql stable set search_path='' as $$ select data from public.docs where path=p $$;
create or replace function public.doc_list(c text,lim int default 1000,srt text default null,before float8 default null) returns table(path text,data jsonb) language sql stable set search_path='' as $$
  select x.path,x.data from public.docs x where x.coll=c and (before is null or (x.data->>'t')::float8<before)
  order by case when srt is null then null else (x.data->>srt)::float8 end desc nulls last limit least(lim,1000) $$;
create or replace function public.doc_since(ts timestamptz) returns table(path text,data jsonb,updated timestamptz) language sql stable set search_path='' as $$
  select x.path,x.data,x.updated from public.docs x where x.updated>ts order by x.updated limit 500 $$;
create or replace function public.doc_set(p text,d jsonb) returns void language sql set search_path='' as $$
  insert into public.docs as t(path,data) values(p,d) on conflict(path) do update set data=excluded.data,updated=clock_timestamp() $$;
create or replace function public.doc_merge(p text,d jsonb) returns void language plpgsql set search_path='' as $$
begin update public.docs set data=app.deep(data,d),updated=clock_timestamp() where path=p; if not found then raise exception 'missing' using errcode='P0002'; end if; end $$;
create or replace function public.doc_del(p text) returns void language sql set search_path='' as $$ delete from public.docs where path=p $$;
create or replace function public.whoami() returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('id',auth.uid(),'owner',app.is_owner(),'member',exists(select 1 from app.people where uid=auth.uid())) $$;

-- invitations: nobody can create an account without a one-time code made for their e-mail ---
create or replace function app.code() returns text language sql volatile set search_path='' as $$
  select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789',1+(get_byte(b,i)&31),1),'') from (select extensions.gen_random_bytes(10) b) r, generate_series(0,9) i $$;
create or replace function app.hash(c text) returns text language sql immutable set search_path='' as $$
  select encode(extensions.digest(upper(regexp_replace(c,'[^A-Za-z0-9]','','g')),'sha256'),'hex') $$;
create or replace function app.issue(e text,k text,o boolean) returns text language plpgsql volatile security definer set search_path='' as $$
declare c text:=app.code(); begin
  insert into app.invites values(lower(trim(e)),app.hash(c),k,o,0,now()+interval '3 days')
  on conflict(email) do update set hash=excluded.hash,kind=excluded.kind,owner=excluded.owner,tries=0,expires=excluded.expires; return c; end $$;
create or replace function public.make_invite(e text) returns text language plpgsql volatile security definer set search_path='' as $$
begin if not app.is_owner() then raise exception 'denied'; end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'bad_email'; end if;
  if exists(select 1 from app.people where email=lower(trim(e))) then raise exception 'exists'; end if;
  return app.issue(e,'join',false); end $$;
create or replace function public.make_reset(u uuid) returns text language plpgsql volatile security definer set search_path='' as $$
begin if not app.is_owner() then raise exception 'denied'; end if;
  return app.issue((select email from app.people where uid=u and not owner),'reset',false); end $$;
create or replace function public.remove_person(u uuid) returns void language plpgsql volatile security definer set search_path='' as $$
begin if not app.is_owner() or u=auth.uid() then raise exception 'denied'; end if;
  delete from public.docs where split_part(path,'/',2)=u::text or path like 'data/users/'||u||'/%'; delete from auth.users where id=u; end $$;

create or replace function app.before_user() returns trigger language plpgsql security definer set search_path='' as $$
declare v app.invites; begin
  select * into v from app.invites where email=lower(new.email) and kind='join' and expires>now() for update;
  if v.email is null or v.hash<>app.hash(coalesce(new.raw_user_meta_data->>'code','')) then raise exception 'invite_required'; end if;
  new.raw_user_meta_data:=coalesce(new.raw_user_meta_data,'{}'::jsonb)-'code'; return new; end $$;
create or replace function app.after_user() returns trigger language plpgsql security definer set search_path='' as $$
begin insert into app.people select new.id,lower(new.email),owner from app.invites where email=lower(new.email);
  delete from app.invites where email=lower(new.email); return new; end $$;
drop trigger if exists majlis_before on auth.users; drop trigger if exists majlis_after on auth.users;
create trigger majlis_before before insert on auth.users for each row execute function app.before_user();
create trigger majlis_after after insert on auth.users for each row execute function app.after_user();

-- make the account straight from a valid invite: no confirmation e-mail, 5 wrong tries per invite
create or replace function public.redeem_invite(e text,c text,pw text) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v app.invites; u uuid:=gen_random_uuid(); em text:=lower(trim(e)); begin
  if length(pw)<10 or length(pw)>72 or em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then return false; end if;
  update app.invites set tries=tries+1 where email=em and kind='join' and expires>now() and tries<5 returning * into v;
  if v.email is null or v.hash<>app.hash(c) then return false; end if;
  if exists(select 1 from auth.users where lower(email)=em) then return false; end if;
  insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at,
    confirmation_token,recovery_token,email_change_token_new,email_change,email_change_token_current,phone_change,phone_change_token,reauthentication_token)
  values('00000000-0000-0000-0000-000000000000',u,'authenticated','authenticated',em,extensions.crypt(pw,extensions.gen_salt('bf',10)),now(),
    '{"provider":"email","providers":["email"]}',jsonb_build_object('code',c),now(),now(),'','','','','','','','');
  insert into auth.identities(provider_id,user_id,identity_data,provider,last_sign_in_at,created_at,updated_at)
  values(u::text,u,jsonb_build_object('sub',u::text,'email',em,'email_verified',true),'email',now(),now(),now());
  return true; end $$;
revoke all on function public.redeem_invite(text,text,text) from public;
grant execute on function public.redeem_invite(text,text,text) to anon,authenticated;

-- password reset with a one-time code from the owner: 5 tries, then the code is dead; every old session is closed
create or replace function public.reset_password(e text,c text,pw text) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v app.invites; u uuid; begin
  if length(pw)<10 or length(pw)>72 then return false; end if;
  update app.invites set tries=tries+1 where email=lower(trim(e)) and kind='reset' and expires>now() and tries<5 returning * into v;
  if v.email is null or v.hash<>app.hash(c) then return false; end if;
  select uid into u from app.people where email=v.email;
  update auth.users set encrypted_password=extensions.crypt(pw,extensions.gen_salt('bf',10)) where id=u;
  delete from auth.sessions where user_id=u; delete from auth.mfa_factors where user_id=u;
  delete from public.docs where path='data/users/'||u||'/lock'; delete from app.invites where email=v.email; return true; end $$;

revoke all on function public.doc_get(text),public.doc_list(text,int,text,float8),public.doc_since(timestamptz),public.doc_set(text,jsonb),public.doc_merge(text,jsonb),public.doc_del(text),public.whoami(),public.make_invite(text),public.make_reset(uuid),public.remove_person(uuid),public.reset_password(text,text,text) from public,anon;
grant execute on function public.doc_get(text),public.doc_list(text,int,text,float8),public.doc_since(timestamptz),public.doc_set(text,jsonb),public.doc_merge(text,jsonb),public.doc_del(text),public.whoami(),public.make_invite(text),public.make_reset(uuid),public.remove_person(uuid) to authenticated;
grant execute on function public.reset_password(text,text,text) to anon,authenticated;
revoke all on all functions in schema app from public, anon;

-- live updates, and "online / typing" for members only
do $$ begin alter publication supabase_realtime add table public.docs; exception when others then null; end $$;
drop policy if exists majlis_hear on realtime.messages; drop policy if exists majlis_say on realtime.messages;
create policy majlis_hear on realtime.messages for select to authenticated using (realtime.topic()='majlis' and app.is_ok());
create policy majlis_say on realtime.messages for insert to authenticated with check (realtime.topic()='majlis' and app.is_ok());

-- normal sign-up: e-mail + password for anyone with the app; the owner approves who gets in
create or replace function app.is_ok() returns boolean language sql stable security definer set search_path='' as $$
  select app.strong() and exists(select 1 from app.people p where p.uid=auth.uid() and (p.owner or (
    coalesce(app.get('access/'||p.uid)->>'s','') <> 'ban' and
    (coalesce(app.get('config/app')->>'approve','true') <> 'true' or app.get('access/'||p.uid)->>'s'='ok')))) $$;
create or replace function app.before_user() returns trigger language plpgsql security definer set search_path='' as $$
declare v app.invites; begin
  if current_setting('app.reg',true)='1' then new.raw_user_meta_data:='{}'; return new; end if;
  select * into v from app.invites where email=lower(new.email) and kind='join' and expires>now() for update;
  if v.email is null or v.hash<>app.hash(coalesce(new.raw_user_meta_data->>'code','')) then raise exception 'invite_required'; end if;
  new.raw_user_meta_data:=coalesce(new.raw_user_meta_data,'{}'::jsonb)-'code'; return new; end $$;
create or replace function app.after_user() returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into app.people(uid,email,owner) values(new.id,lower(new.email),coalesce((select owner from app.invites where email=lower(new.email)),false))
  on conflict(uid) do nothing;
  delete from app.invites where email=lower(new.email); return new; end $$;
create or replace function public.register(e text,pw text) returns text language plpgsql volatile security definer set search_path='' as $$
declare u uuid:=gen_random_uuid(); em text:=lower(trim(e)); begin
  if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(em)>200 then return 'email'; end if;
  if length(pw)<8 or length(pw)>72 then return 'weak'; end if;
  if exists(select 1 from auth.users where lower(email)=em) then return 'exists'; end if;
  if (select count(*) from auth.users where created_at>now()-interval '1 hour')>=20 then return 'busy'; end if;
  perform set_config('app.reg','1',true);
  insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at,
    confirmation_token,recovery_token,email_change_token_new,email_change,email_change_token_current,phone_change,phone_change_token,reauthentication_token)
  values('00000000-0000-0000-0000-000000000000',u,'authenticated','authenticated',em,extensions.crypt(pw,extensions.gen_salt('bf',10)),now(),
    '{"provider":"email","providers":["email"]}','{}',now(),now(),'','','','','','','','');
  insert into auth.identities(provider_id,user_id,identity_data,provider,last_sign_in_at,created_at,updated_at)
  values(u::text,u,jsonb_build_object('sub',u::text,'email',em,'email_verified',true),'email',now(),now(),now());
  perform set_config('app.reg','',true);
  return 'ok'; end $$;
revoke all on function public.register(text,text) from public;
grant execute on function public.register(text,text) to anon,authenticated;
create or replace function public.reset_password(e text,c text,pw text) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v app.invites; u uuid; begin
  if length(pw)<8 or length(pw)>72 then return false; end if;
  update app.invites set tries=tries+1 where email=lower(trim(e)) and kind='reset' and expires>now() and tries<5 returning * into v;
  if v.email is null or v.hash<>app.hash(c) then return false; end if;
  select uid into u from app.people where email=v.email;
  update auth.users set encrypted_password=extensions.crypt(pw,extensions.gen_salt('bf',10)) where id=u;
  delete from auth.sessions where user_id=u; delete from auth.mfa_factors where user_id=u;
  delete from public.docs where path='data/users/'||u||'/lock'; delete from app.invites where email=v.email; return true; end $$;

-- ⬇️ اكتب بريدك هنا وشغّل. بعدها اعمل حساب عادي من التطبيق بنفس البريد، فبتصير المشرف.
-- (إذا عندك حساب مشرف ونسيت كلمة السر: النتيجة رمز استرجاع، استعمله بـ «نسيت كلمة السر».)
select app.issue('OWNER@EXAMPLE.COM', case when exists(select 1 from app.people where owner) then 'reset' else 'join' end, true) as "رمز";
