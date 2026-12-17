-- MAHAVEER   /   DEMONSTRATION ONLY   /   008
-- Run this whole file in DBeaver with Alt+X. The final result shows the counts.
-- Synthetic data only. No medical, pricing, tax or prescribing guidance.
-- The entire write is one atomic DO statement. No passwords or payments are created.
-- Default installation. Creates a separate schema in this database.
-- Existing clinic tables in public are outside this script's search path.
DO $mp008$
DECLARE
  target constant text := 'mahaveer_demo_008';

  r record; uid bigint; did bigint; actor bigint; iid bigint; bid bigint; rid bigint; tid bigint;
  ist_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  keytag text; label text; caption text; art text; shade text; bg text; n integer;
  tone text[] := ARRAY['#147569','#2355a0','#a55224','#7b468b','#137493','#b34e53','#416c38','#6451a6'];
  pale text[] := ARRAY['#e2f4ec','#e6effd','#fff0dc','#f6eaf8','#e2f3fa','#ffeaea','#eef5df','#eeeafa'];
BEGIN
  PERFORM set_config('TimeZone','Asia/Kolkata',true);
  PERFORM set_config('lock_timeout','5s',true);
  PERFORM pg_advisory_xact_lock(199761008);
  IF to_regnamespace(target) IS NOT NULL AND
     to_regclass('mahaveer_demo_008.mp8_demo_keys') IS NULL THEN
    RAISE EXCEPTION 'Schema name already in use. No changes made.';
  END IF;
  IF to_regnamespace(target) IS NULL THEN
    CREATE SCHEMA mahaveer_demo_008;
  END IF;
  PERFORM set_config('search_path','mahaveer_demo_008, pg_temp',true);
  IF current_schema() IS DISTINCT FROM target THEN RAISE EXCEPTION 'Cannot access demo schema'; END IF;
  IF to_regclass('mahaveer_demo_008.mp8_demo_keys') IS NULL THEN
    -- Install the supplied eight migrations once, inside this isolated namespace.
CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE SEQUENCE IF NOT EXISTS patient_number_seq;
CREATE SEQUENCE IF NOT EXISTS invoice_number_seq;
CREATE SEQUENCE IF NOT EXISTS appointment_number_seq;
CREATE TABLE IF NOT EXISTS clinic_settings (
 id integer PRIMARY KEY DEFAULT 1 CHECK(id=1), name text NOT NULL DEFAULT 'Mahaveer Poly Clinic',
 tagline text NOT NULL DEFAULT 'Care that comes together.', address text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '',
 opening_hours text NOT NULL DEFAULT '', timezone text NOT NULL DEFAULT 'Asia/Kolkata', preview_mode boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO clinic_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS users (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, password_hash text NOT NULL,
 role text NOT NULL CHECK(role IN ('owner','receptionist','doctor','physio','lab','lab_manager','pharmacy','inventory','accountant')),
 active boolean NOT NULL DEFAULT true, must_change_password boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 token_hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS departments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL UNIQUE, description text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS doctors (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id bigint UNIQUE REFERENCES users(id), department_id bigint REFERENCES departments(id),
 name text NOT NULL, qualification text NOT NULL, registration_no text NOT NULL DEFAULT '', specialization text NOT NULL,
 bio text NOT NULL DEFAULT '', experience_years integer NOT NULL DEFAULT 0 CHECK(experience_years>=0),
 consultation_fee_paise bigint NOT NULL CHECK(consultation_fee_paise>=0), active boolean NOT NULL DEFAULT true,
 referred_by text NOT NULL DEFAULT '', is_demo boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS doctor_slots (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, doctor_id bigint NOT NULL REFERENCES doctors(id),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, available boolean NOT NULL DEFAULT true,
 CHECK(ends_at>starts_at), UNIQUE(doctor_id,starts_at)
);
CREATE INDEX IF NOT EXISTS doctor_slot_dates ON doctor_slots(doctor_id,starts_at);
CREATE TABLE IF NOT EXISTS referrers (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, kind text NOT NULL CHECK(kind IN ('doctor','patient','campaign','other')),
 phone text NOT NULL DEFAULT '', organization text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS patients (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, patient_no text NOT NULL UNIQUE DEFAULT ('MPC-'||lpad(nextval('patient_number_seq')::text,6,'0')),
 name text NOT NULL, phone text NOT NULL CHECK(phone ~ '^[0-9]{10,15}$'), date_of_birth date NOT NULL, gender text NOT NULL CHECK(gender IN ('female','male','other','unspecified')),
 email text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '', emergency_contact text NOT NULL DEFAULT '',
 category text NOT NULL DEFAULT 'General', referrer_id bigint REFERENCES referrers(id), consent_at timestamptz NOT NULL,
 created_by bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS patients_phone_idx ON patients(phone);
CREATE INDEX IF NOT EXISTS patients_name_idx ON patients(lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS patients_identity_idx ON patients(phone,lower(name),date_of_birth);
CREATE TABLE IF NOT EXISTS appointments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, appointment_no text NOT NULL UNIQUE DEFAULT ('APT-'||lpad(nextval('appointment_number_seq')::text,6,'0')),
 patient_id bigint REFERENCES patients(id), slot_id bigint NOT NULL REFERENCES doctor_slots(id),
 requested_name text NOT NULL, requested_phone text NOT NULL, requested_dob date NOT NULL, requested_gender text NOT NULL DEFAULT 'unspecified',
 reason text NOT NULL DEFAULT '', source text NOT NULL CHECK(source IN ('website','frontdesk')), referrer_id bigint REFERENCES referrers(id),
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','confirmed','arrived','in_consultation','completed','cancelled','no_show')),
 consent_at timestamptz NOT NULL DEFAULT now(), created_by bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(status IN ('requested','cancelled') OR patient_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS appointments_active_slot ON appointments(slot_id) WHERE status NOT IN ('cancelled','no_show');
CREATE INDEX IF NOT EXISTS appointments_patient ON appointments(patient_id,created_at DESC);
CREATE TABLE IF NOT EXISTS encounters (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, appointment_id bigint NOT NULL UNIQUE REFERENCES appointments(id),
 patient_id bigint NOT NULL REFERENCES patients(id), doctor_id bigint NOT NULL REFERENCES doctors(id),
 complaint text NOT NULL DEFAULT '', diagnosis text NOT NULL DEFAULT '', clinical_notes text NOT NULL DEFAULT '', allergies text NOT NULL DEFAULT '',
 vitals jsonb NOT NULL DEFAULT '{}', follow_up_date date, signed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS encounters_patient ON encounters(patient_id,created_at DESC);
CREATE TABLE IF NOT EXISTS suppliers (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, phone text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '', gstin text NOT NULL DEFAULT '', address text NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS inventory_items (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, sku text NOT NULL UNIQUE, name text NOT NULL, generic_name text NOT NULL DEFAULT '',
 kind text NOT NULL CHECK(kind IN ('medicine','consumable')), unit text NOT NULL DEFAULT 'unit', prescription_required boolean NOT NULL DEFAULT false,
 selling_price_paise bigint NOT NULL CHECK(selling_price_paise>=0), tax_bps integer NOT NULL DEFAULT 0 CHECK(tax_bps BETWEEN 0 AND 10000),
 reorder_level integer NOT NULL DEFAULT 10 CHECK(reorder_level>=0), active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS inventory_batches (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, item_id bigint NOT NULL REFERENCES inventory_items(id), supplier_id bigint REFERENCES suppliers(id),
 batch_no text NOT NULL, expires_on date NOT NULL, quantity integer NOT NULL CHECK(quantity>=0), cost_price_paise bigint NOT NULL CHECK(cost_price_paise>=0),
 received_at timestamptz NOT NULL DEFAULT now(), UNIQUE(item_id,batch_no)
);
CREATE INDEX IF NOT EXISTS stock_fefo ON inventory_batches(item_id,expires_on);
CREATE TABLE IF NOT EXISTS prescriptions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, encounter_id bigint NOT NULL REFERENCES encounters(id), patient_id bigint NOT NULL REFERENCES patients(id),
 doctor_id bigint NOT NULL REFERENCES doctors(id), notes text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS prescription_items (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, prescription_id bigint NOT NULL REFERENCES prescriptions(id), item_id bigint NOT NULL REFERENCES inventory_items(id),
 dosage text NOT NULL, frequency text NOT NULL, duration text NOT NULL, instructions text NOT NULL DEFAULT '',
 quantity integer NOT NULL CHECK(quantity>0), dispensed_quantity integer NOT NULL DEFAULT 0 CHECK(dispensed_quantity>=0 AND dispensed_quantity<=quantity),
 UNIQUE(prescription_id,item_id)
);
CREATE TABLE IF NOT EXISTS lab_tests (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE, name text NOT NULL, category text NOT NULL DEFAULT 'Pathology',
 sample_type text NOT NULL, turnaround_hours integer NOT NULL DEFAULT 24 CHECK(turnaround_hours>0), preparation text NOT NULL DEFAULT '',
 price_paise bigint NOT NULL CHECK(price_paise>=0), reference_note text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS lab_orders (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, patient_id bigint NOT NULL REFERENCES patients(id), doctor_id bigint REFERENCES doctors(id),
 encounter_id bigint REFERENCES encounters(id), referrer_id bigint REFERENCES referrers(id), external_doctor text NOT NULL DEFAULT '',
 status text NOT NULL DEFAULT 'ordered' CHECK(status IN ('ordered','collected','processing','awaiting_review','released')),
 sample_code text NOT NULL UNIQUE, collected_at timestamptz, collected_by bigint REFERENCES users(id),
 results_entered_by bigint REFERENCES users(id), reviewed_by bigint REFERENCES users(id), released_at timestamptz,
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(status<>'released' OR (reviewed_by IS NOT NULL AND results_entered_by IS NOT NULL AND reviewed_by<>results_entered_by))
);
CREATE TABLE IF NOT EXISTS lab_order_items (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id bigint NOT NULL REFERENCES lab_orders(id), test_id bigint NOT NULL REFERENCES lab_tests(id),
 price_paise bigint NOT NULL CHECK(price_paise>=0), result text NOT NULL DEFAULT '', units text NOT NULL DEFAULT '', reference_range text NOT NULL DEFAULT '',
 flag text NOT NULL DEFAULT 'pending' CHECK(flag IN ('pending','normal','low','high','critical','not_applicable')), UNIQUE(order_id,test_id)
);
CREATE TABLE IF NOT EXISTS invoices (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_no text NOT NULL UNIQUE DEFAULT ('MPC-INV-'||lpad(nextval('invoice_number_seq')::text,7,'0')),
 patient_id bigint NOT NULL REFERENCES patients(id), doctor_id bigint REFERENCES doctors(id), referrer_id bigint REFERENCES referrers(id),
 kind text NOT NULL CHECK(kind IN ('consultation','lab','pharmacy','physio')), appointment_id bigint UNIQUE REFERENCES appointments(id),
 lab_order_id bigint UNIQUE REFERENCES lab_orders(id), prescription_id bigint REFERENCES prescriptions(id),
 subtotal_paise bigint NOT NULL CHECK(subtotal_paise>=0), discount_paise bigint NOT NULL DEFAULT 0 CHECK(discount_paise>=0),
 tax_paise bigint NOT NULL DEFAULT 0 CHECK(tax_paise>=0), total_paise bigint NOT NULL CHECK(total_paise>=0),
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(discount_paise<=subtotal_paise), CHECK(total_paise=subtotal_paise-discount_paise+tax_paise)
);
CREATE INDEX IF NOT EXISTS invoices_patient ON invoices(patient_id,created_at DESC);
CREATE TABLE IF NOT EXISTS invoice_items (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_id bigint NOT NULL REFERENCES invoices(id), item_id bigint REFERENCES inventory_items(id),
 description text NOT NULL, quantity integer NOT NULL CHECK(quantity>0), unit_price_paise bigint NOT NULL CHECK(unit_price_paise>=0),
 tax_bps integer NOT NULL DEFAULT 0 CHECK(tax_bps BETWEEN 0 AND 10000), line_total_paise bigint NOT NULL CHECK(line_total_paise>=0)
);
CREATE TABLE IF NOT EXISTS payments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_id bigint NOT NULL REFERENCES invoices(id), amount_paise bigint NOT NULL CHECK(amount_paise>0),
 kind text NOT NULL DEFAULT 'payment' CHECK(kind IN ('payment','refund')), method text NOT NULL CHECK(method IN ('cash','upi','card','bank')),
 reference text NOT NULL DEFAULT '', reason text NOT NULL DEFAULT '', idempotency_key text NOT NULL UNIQUE,
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), CHECK(kind<>'refund' OR length(reason)>2)
);
CREATE TABLE IF NOT EXISTS stock_movements (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, batch_id bigint NOT NULL REFERENCES inventory_batches(id), quantity integer NOT NULL CHECK(quantity<>0),
 kind text NOT NULL CHECK(kind IN ('receive','dispense','adjustment')), reason text NOT NULL, invoice_id bigint REFERENCES invoices(id),
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rehab_plans (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, patient_id bigint NOT NULL REFERENCES patients(id), doctor_id bigint NOT NULL REFERENCES doctors(id),
 title text NOT NULL, goals text NOT NULL, planned_sessions integer NOT NULL CHECK(planned_sessions>0),
 session_fee_paise bigint NOT NULL CHECK(session_fee_paise>=0), status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','paused')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS rehab_sessions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, plan_id bigint NOT NULL REFERENCES rehab_plans(id), session_date date NOT NULL,
 notes text NOT NULL, pain_score integer CHECK(pain_score BETWEEN 0 AND 10), invoice_id bigint UNIQUE REFERENCES invoices(id), created_by bigint NOT NULL REFERENCES users(id),
 UNIQUE(plan_id,session_date)
);
CREATE TABLE IF NOT EXISTS care_programs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL UNIQUE, description text NOT NULL, category text NOT NULL, active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS service_requests (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, phone text NOT NULL, service text NOT NULL CHECK(service IN ('lab','pharmacy','physio','callback','program')),
 message text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'new' CHECK(status IN ('new','contacted','resolved')), consent_at timestamptz NOT NULL DEFAULT now(),
 assigned_to bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_logs (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor_id bigint REFERENCES users(id), action text NOT NULL, entity_type text NOT NULL,
 entity_id text NOT NULL DEFAULT '', metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_time ON audit_logs(created_at DESC);
CREATE OR REPLACE VIEW invoice_balances AS
 SELECT i.*,COALESCE(p.paid_paise,0)::bigint AS paid_paise,(i.total_paise-COALESCE(p.paid_paise,0))::bigint AS balance_paise,
 CASE WHEN COALESCE(p.paid_paise,0)>=i.total_paise THEN 'paid' WHEN COALESCE(p.paid_paise,0)>0 THEN 'partial' ELSE 'unpaid' END AS payment_status
 FROM invoices i LEFT JOIN (SELECT invoice_id,SUM(CASE WHEN kind='refund' THEN -amount_paise ELSE amount_paise END) AS paid_paise FROM payments GROUP BY invoice_id) p ON p.invoice_id=i.id;
CREATE OR REPLACE VIEW inventory_summary AS
 SELECT i.*,COALESCE(SUM(b.quantity),0)::bigint AS total_stock,
 COALESCE(SUM(CASE WHEN b.expires_on>=CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS sellable_stock,
 COALESCE(SUM(CASE WHEN b.expires_on<CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS expired_stock,
 COALESCE(SUM(CASE WHEN b.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+60 THEN b.quantity ELSE 0 END),0)::bigint AS expiring_stock
 FROM inventory_items i LEFT JOIN inventory_batches b ON b.item_id=i.id GROUP BY i.id;
INSERT INTO schema_migrations(version) VALUES('001') ON CONFLICT DO NOTHING;





ALTER TABLE clinic_settings ALTER COLUMN preview_mode SET DEFAULT false;
UPDATE clinic_settings SET preview_mode=false WHERE id=1;
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS upi_id text NOT NULL DEFAULT '';
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS upi_payee text NOT NULL DEFAULT '';
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS about_text text NOT NULL DEFAULT '';
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS reminder_ahead integer NOT NULL DEFAULT 5 CHECK(reminder_ahead BETWEEN 1 AND 20);
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS average_visit_minutes integer NOT NULL DEFAULT 5 CHECK(average_visit_minutes BETWEEN 1 AND 120);
ALTER TABLE clinic_settings ADD COLUMN IF NOT EXISTS doctor_discount_bps integer NOT NULL DEFAULT 0 CHECK(doctor_discount_bps BETWEEN 0 AND 5000);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('owner','receptionist','doctor','physio','lab','lab_manager','pharmacy','inventory','accountant','patient'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS user_id bigint UNIQUE REFERENCES users(id);
ALTER TABLE patients ADD COLUMN IF NOT EXISTS whatsapp_consent boolean NOT NULL DEFAULT false;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS whatsapp_consent_at timestamptz;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS utm jsonb NOT NULL DEFAULT '{}';
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS can_edit_fee boolean NOT NULL DEFAULT false;
ALTER TABLE lab_tests ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
ALTER TABLE lab_tests ADD COLUMN IF NOT EXISTS home_collection boolean NOT NULL DEFAULT false;
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS home_delivery boolean NOT NULL DEFAULT false;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS referral_note text NOT NULL DEFAULT '';
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS service text NOT NULL DEFAULT 'consultation' CHECK(service IN ('consultation','physio'));
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_kind_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_kind_check CHECK(kind IN ('consultation','lab','pharmacy','physio','refreshment'));
ALTER TABLE invoices ALTER COLUMN patient_id DROP NOT NULL;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS buyer_doctor_id bigint REFERENCES doctors(id);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason text;
CREATE TABLE IF NOT EXISTS documents (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner_id bigint NOT NULL REFERENCES users(id), patient_id bigint REFERENCES patients(id),
 purpose text NOT NULL CHECK(purpose IN ('prescription','supplier_bill','lab_attachment')), filename text NOT NULL, mime_type text NOT NULL,
 content bytea NOT NULL, size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS otp_challenges (
 id text PRIMARY KEY, phone text NOT NULL, code_hash text NOT NULL, attempts integer NOT NULL DEFAULT 0,
 expires_at timestamptz NOT NULL, consumed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_phone_time ON otp_challenges(phone,created_at);
CREATE TABLE IF NOT EXISTS api_rate_buckets (key text PRIMARY KEY, hits integer NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS daily_token_counters (service_date date PRIMARY KEY, last_number integer NOT NULL CHECK(last_number>0));
CREATE TABLE IF NOT EXISTS queue_tokens (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_id bigint NOT NULL UNIQUE REFERENCES invoices(id),
 appointment_id bigint UNIQUE REFERENCES appointments(id), patient_id bigint NOT NULL REFERENCES patients(id), doctor_id bigint REFERENCES doctors(id),
 service text NOT NULL, service_date date NOT NULL, number integer NOT NULL CHECK(number>0), scheduled_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','called','serving','done','skipped','cancelled')),
 issued_at timestamptz NOT NULL DEFAULT now(), called_at timestamptz, started_at timestamptz, completed_at timestamptz,
 UNIQUE(service_date,number)
);
CREATE INDEX IF NOT EXISTS queue_day_doctor ON queue_tokens(service_date,doctor_id,status,number);
CREATE TABLE IF NOT EXISTS payment_submissions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, invoice_id bigint NOT NULL REFERENCES invoices(id), patient_id bigint NOT NULL REFERENCES patients(id),
 reference text NOT NULL UNIQUE, amount_paise bigint NOT NULL CHECK(amount_paise>0),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), review_note text NOT NULL DEFAULT '', reviewed_by bigint REFERENCES users(id),
 payment_id bigint UNIQUE REFERENCES payments(id), created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz
);
CREATE TABLE IF NOT EXISTS payment_provider_orders (
 provider_order_id text PRIMARY KEY, invoice_id bigint NOT NULL REFERENCES invoices(id), amount_paise bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS provider_webhook_events (event_id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS payments_non_cash_reference ON payments(reference) WHERE method<>'cash' AND kind='payment' AND reference<>'';
CREATE TABLE IF NOT EXISTS notification_outbox (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, patient_id bigint REFERENCES patients(id), phone text NOT NULL, event text NOT NULL,
 params jsonb NOT NULL, dedupe_key text NOT NULL UNIQUE, status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','delivered','read','failed','blocked','cancelled')),
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(), locked_at timestamptz,
 provider_id text, error_code text, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS notification_pending ON notification_outbox(status,next_attempt_at);
CREATE TABLE IF NOT EXISTS alert_definitions (code text PRIMARY KEY, category text NOT NULL, severity text NOT NULL, title text NOT NULL, message text NOT NULL, audience text[] NOT NULL);
CREATE TABLE IF NOT EXISTS alerts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL REFERENCES alert_definitions(code), entity_type text NOT NULL DEFAULT '', entity_id text NOT NULL DEFAULT '',
 detail text NOT NULL DEFAULT '', dedupe_key text UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz
);
CREATE TABLE IF NOT EXISTS alert_reads (alert_id bigint NOT NULL REFERENCES alerts(id),user_id bigint NOT NULL REFERENCES users(id),read_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(alert_id,user_id));
CREATE TABLE IF NOT EXISTS lab_partners (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, contact_name text NOT NULL DEFAULT '', phone text NOT NULL, email text NOT NULL DEFAULT '',
 address text NOT NULL DEFAULT '', registration_no text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS lab_partner_prices (partner_id bigint REFERENCES lab_partners(id),test_id bigint REFERENCES lab_tests(id),price_paise bigint NOT NULL CHECK(price_paise>=0),PRIMARY KEY(partner_id,test_id));
CREATE TABLE IF NOT EXISTS collection_slots (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, capacity integer NOT NULL CHECK(capacity>0),
 active boolean NOT NULL DEFAULT true, CHECK(ends_at>starts_at), UNIQUE(starts_at,ends_at)
);
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS partner_id bigint REFERENCES lab_partners(id);
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'internal' CHECK(direction IN ('internal','inbound','outbound'));
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS collection_mode text NOT NULL DEFAULT 'clinic' CHECK(collection_mode IN ('clinic','home','partner'));
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS collection_address text NOT NULL DEFAULT '';
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS collection_slot_id bigint REFERENCES collection_slots(id);
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS transport_note text NOT NULL DEFAULT '';
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS partner_reference text NOT NULL DEFAULT '';
ALTER TABLE lab_orders ADD COLUMN IF NOT EXISTS report_document_id bigint REFERENCES documents(id);
CREATE TABLE IF NOT EXISTS lab_sample_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id bigint NOT NULL REFERENCES lab_orders(id), event text NOT NULL,
 notes text NOT NULL DEFAULT '', actor_id bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS purchase_bills (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, supplier_id bigint NOT NULL REFERENCES suppliers(id), bill_number text NOT NULL, bill_date date NOT NULL,
 due_date date NOT NULL, document_id bigint NOT NULL REFERENCES documents(id), total_paise bigint NOT NULL CHECK(total_paise>0),
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(supplier_id,bill_number), CHECK(due_date>=bill_date)
);
CREATE TABLE IF NOT EXISTS purchase_bill_lines (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, purchase_bill_id bigint NOT NULL REFERENCES purchase_bills(id),item_id bigint NOT NULL REFERENCES inventory_items(id),
 batch_no text NOT NULL, quantity integer NOT NULL CHECK(quantity>0), expires_on date NOT NULL, cost_price_paise bigint NOT NULL CHECK(cost_price_paise>=0),
 selling_price_paise bigint NOT NULL CHECK(selling_price_paise>=0), UNIQUE(purchase_bill_id,item_id,batch_no)
);
CREATE TABLE IF NOT EXISTS supplier_payments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, purchase_bill_id bigint NOT NULL REFERENCES purchase_bills(id),amount_paise bigint NOT NULL CHECK(amount_paise>0),
 method text NOT NULL CHECK(method IN ('cash','upi','bank','card')),reference text NOT NULL DEFAULT '',idempotency_key text NOT NULL UNIQUE,created_by bigint NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS purchase_bill_id bigint REFERENCES purchase_bills(id);
ALTER TABLE inventory_batches ADD COLUMN IF NOT EXISTS selling_price_paise bigint CHECK(selling_price_paise>=0);
CREATE OR REPLACE VIEW purchase_balances AS SELECT b.*,COALESCE(p.paid_paise,0)::bigint AS paid_paise,(b.total_paise-COALESCE(p.paid_paise,0))::bigint AS balance_paise FROM purchase_bills b LEFT JOIN (SELECT purchase_bill_id,SUM(amount_paise) AS paid_paise FROM supplier_payments GROUP BY purchase_bill_id)p ON p.purchase_bill_id=b.id;
CREATE TABLE IF NOT EXISTS patient_cart (patient_id bigint REFERENCES patients(id),item_id bigint REFERENCES inventory_items(id),quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 100),PRIMARY KEY(patient_id,item_id));
CREATE TABLE IF NOT EXISTS patient_wishlist (patient_id bigint REFERENCES patients(id),item_id bigint REFERENCES inventory_items(id),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(patient_id,item_id));
CREATE TABLE IF NOT EXISTS pharmacy_orders (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,patient_id bigint NOT NULL REFERENCES patients(id),invoice_id bigint UNIQUE REFERENCES invoices(id),
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','accepted','packing','out_for_delivery','delivered','ready_for_pickup','collected','rejected','cancelled')),
 delivery_mode text NOT NULL CHECK(delivery_mode IN ('delivery','pickup')),delivery_address text NOT NULL DEFAULT '',referrer_id bigint REFERENCES referrers(id),referral_note text NOT NULL DEFAULT '',
 prescription_id bigint REFERENCES prescriptions(id),prescription_document_id bigint REFERENCES documents(id),verified_by bigint REFERENCES users(id),review_note text NOT NULL DEFAULT '',
 tracking_reference text NOT NULL DEFAULT '',created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),request_key text UNIQUE
);
CREATE TABLE IF NOT EXISTS pharmacy_order_items (order_id bigint REFERENCES pharmacy_orders(id),item_id bigint REFERENCES inventory_items(id),quantity integer NOT NULL CHECK(quantity>0),PRIMARY KEY(order_id,item_id));
CREATE TABLE IF NOT EXISTS refreshments (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,name text NOT NULL UNIQUE,price_paise bigint NOT NULL CHECK(price_paise>=0),stock integer NOT NULL DEFAULT 0 CHECK(stock>=0),active boolean NOT NULL DEFAULT true,image_url text NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS refreshment_sale_items (invoice_id bigint REFERENCES invoices(id),refreshment_id bigint REFERENCES refreshments(id),quantity integer NOT NULL CHECK(quantity>0),PRIMARY KEY(invoice_id,refreshment_id));
CREATE TABLE IF NOT EXISTS referrals (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,patient_id bigint NOT NULL REFERENCES patients(id),doctor_id bigint NOT NULL REFERENCES doctors(id),
 service text NOT NULL CHECK(service IN ('consultation','lab','pharmacy','physio','external')),destination text NOT NULL,notes text NOT NULL DEFAULT '',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS referrals_doctor_date ON referrals(doctor_id,created_at);
CREATE TABLE IF NOT EXISTS expenses (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,category text NOT NULL,description text NOT NULL,amount_paise bigint NOT NULL CHECK(amount_paise>0),expense_date date NOT NULL,reference text NOT NULL DEFAULT '',created_by bigint REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO schema_migrations(version) VALUES('002') ON CONFLICT DO NOTHING;





INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_booked','appointments','info','Appointment registered','A new appointment is awaiting payment.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_paid','appointments','info','Appointment payment confirmed','Payment is complete; the daily token can be issued.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_cancelled','appointments','info','Appointment cancelled','A cancelled appointment has released its time slot.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_no_show','appointments','info','Patient did not attend','Reception marked a visit as a no-show.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_arrived','appointments','info','Patient checked in','The patient is ready for their consultation.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_completed','appointments','info','Consultation completed','Signed consultation notes are available.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('appointment_expired','appointments','warning','Unpaid booking expired','The payment hold expired and the time slot was released.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('slot_added','appointments','info','Doctor availability published','New appointment times are available to patients.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('slot_blocked','appointments','warning','Doctor availability changed','A doctor time slot was blocked.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('fee_changed','appointments','info','Consultation fee updated','The new fee applies to new bookings; existing bills retain their original amount.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_issued','queue','info','Daily token issued','A paid visit has joined the daily queue.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_called','queue','info','Patient token called','The doctor or reception called the next patient.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_serving','queue','info','Consultation started','The assigned clinician has started the consultation.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_done','queue','info','Token completed','The visit is complete and queue estimates have been updated.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_skipped','queue','info','Token skipped','The patient was not ready when called.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('token_cancelled','queue','info','Token cancelled','This token will not be reused today.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('queue_reminder','queue','info','Patient reminder queued','The patient is nearing their turn.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('queue_delay','queue','warning','Queue delay','Review the waiting time and notify affected patients.',ARRAY['owner','receptionist','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('invoice_created','payments','info','New invoice','A bill has been created for a service.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('payment_received','payments','info','Payment recorded','An authorized staff member confirmed a payment.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('payment_submitted','payments','info','UPI payment needs verification','A patient submitted a transaction reference. Verify settlement before approval.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('payment_rejected','payments','info','Payment reference rejected','Reception rejected a submitted payment reference.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('refund_recorded','payments','info','Refund recorded','A refund was added to the payment ledger.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('invoice_overdue','payments','warning','Outstanding patient payment','A patient invoice still has an unpaid balance.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('payment_duplicate','payments','info','Duplicate payment prevented','A reused payment reference was rejected.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('webhook_failed','payments','warning','Payment webhook rejected','Provider signature or payment details did not match.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('expense_recorded','payments','info','Clinic expense recorded','A miscellaneous clinic expense was recorded.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('refreshment_sold','payments','info','Refreshment sale recorded','A paid refreshment sale reduced available stock.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_order_created','lab','info','Lab order registered','A laboratory order and its bill are ready.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('sample_collected','lab','info','Sample collected','Sample collection has been recorded.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('sample_processing','lab','info','Testing in progress','The laboratory started testing the sample.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_review','lab','info','Report needs review','A second authorized reviewer must verify the results.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_released','lab','info','Paid report released','The reviewed report is available in the patient portal.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_critical','lab','critical','Critical result flagged','A clinician should promptly review the flagged laboratory result.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_release_blocked','lab','warning','Report release blocked','Payment or reviewer requirements have not been satisfied.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('lab_partner_added','lab','info','Lab partner added','A new laboratory exchange partner is active.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('sample_received','lab','info','Partner sample received','An incoming partner sample entered the tracking ledger.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('sample_dispatched','lab','info','Sample sent to partner','An outgoing laboratory sample was dispatched.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('home_collection_booked','lab','info','Home collection booked','A patient reserved an available sample collection window.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('collection_schedule_added','lab','info','Collection availability added','New home collection capacity has been published.',ARRAY['owner','lab','lab_manager']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_order_created','pharmacy','info','Pharmacy order requested','Review the order, stock and prescription before acceptance.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_order_accepted','pharmacy','info','Pharmacy order accepted','Stock was allocated and an invoice created.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_order_rejected','pharmacy','info','Pharmacy order rejected','The patient was informed why the order could not be accepted.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_packing','pharmacy','info','Order is being packed','A paid order is being prepared.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_dispatched','pharmacy','info','Order out for delivery','The order was handed over for delivery.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_delivered','pharmacy','info','Order delivered','Delivery completion was recorded.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_pickup','pharmacy','info','Order ready for pickup','The paid order is ready for collection.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('pharmacy_collected','pharmacy','info','Order collected','The patient collected their pharmacy order.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_low','pharmacy','warning','Low stock','Sellable stock is at or below the reorder level.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_empty','pharmacy','warning','Medicine out of stock','No unexpired stock remains.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_expiring','pharmacy','warning','Medicine expires within 30 days','Review this batch before its expiry date.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_expiry_7','pharmacy','warning','Medicine expires within 7 days','Prioritize this batch for review or return.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_expiry_1','pharmacy','warning','Medicine expires tomorrow','Remove the batch from future dispensing plans.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_expired','pharmacy','critical','Expired stock','Expired medicine cannot be dispensed.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('purchase_received','pharmacy','info','Supplier bill and stock received','Stock was added against a verified supplier bill.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('supplier_due','pharmacy','warning','Supplier payment due','An unpaid supplier bill has reached its due date.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('supplier_paid','pharmacy','info','Supplier payment recorded','The payment reduced the outstanding supplier balance.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('stock_adjusted','pharmacy','info','Stock adjustment recorded','An authorized stock correction was recorded.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('doctor_discount','pharmacy','info','Doctor buyer discount applied','The configured discount was applied to a verified doctor buyer.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('prescription_created','pharmacy','info','Prescription recorded','A clinician added a medicine prescription.',ARRAY['owner','pharmacy','inventory']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('patient_registered','clinical','info','Patient registered','A patient record was created with consent.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('patient_updated','clinical','info','Patient details updated','Registration details have changed.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('encounter_signed','clinical','info','Consultation notes signed','The signed clinical record is locked from editing.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('referral_created','clinical','info','Clinical referral recorded','A doctor referred a patient to another service.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('rehab_created','clinical','info','Physiotherapy plan created','A new treatment plan has been recorded.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('rehab_session','clinical','info','Physiotherapy session recorded','A completed session and its charge were recorded.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('rehab_completed','clinical','info','Physiotherapy plan completed','All planned sessions have been completed.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('follow_up_due','clinical','warning','Follow-up due','A recorded clinical follow-up date is due.',ARRAY['owner','doctor','physio']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('user_created','operations','info','Staff account created','The account must change its temporary password.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('user_changed','operations','info','Staff access changed','Existing sessions were revoked after an access change.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('password_changed','operations','info','Password changed','Other sessions were signed out.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('settings_updated','operations','info','Clinic settings changed','Shared clinic settings were updated.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('notification_failed','operations','warning','WhatsApp delivery failed','Check the notification log and approved template configuration.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('notification_blocked','operations','warning','WhatsApp is not configured','Messages remain unsent until server credentials and templates are configured.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('consent_revoked','operations','info','WhatsApp consent withdrawn','Future optional WhatsApp updates have been disabled.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('data_exported','operations','info','Data export recorded','An authorized export was added to the audit trail.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('login_recorded','operations','info','Staff sign-in recorded','An account successfully signed in.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('document_uploaded','operations','info','Private document uploaded','A document was stored behind authenticated access.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('catalog_updated','operations','info','Service catalog updated','Published services or products have changed.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('service_request','operations','info','Patient enquiry received','Reception has a new service enquiry.',ARRAY['owner']) ON CONFLICT(code) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,audience=EXCLUDED.audience,severity=EXCLUDED.severity;
INSERT INTO alert_definitions(code,category,severity,title,message,audience) VALUES('refund_review','payments','warning','Cancelled visit payment review','A cancelled visit has a received payment. Review any refund with the patient.',ARRAY['owner','receptionist','accountant']) ON CONFLICT(code) DO NOTHING;
INSERT INTO schema_migrations(version) VALUES('003') ON CONFLICT DO NOTHING;





DROP VIEW IF EXISTS invoice_balances;
DROP VIEW IF EXISTS inventory_summary;
CREATE OR REPLACE VIEW invoice_balances AS
 SELECT i.*,COALESCE(p.paid_paise,0)::bigint AS paid_paise,(CASE WHEN i.voided_at IS NOT NULL THEN 0 ELSE i.total_paise-COALESCE(p.paid_paise,0) END)::bigint AS balance_paise,
 CASE WHEN i.voided_at IS NOT NULL THEN 'void' WHEN COALESCE(p.paid_paise,0)>=i.total_paise THEN 'paid' WHEN COALESCE(p.paid_paise,0)>0 THEN 'partial' ELSE 'unpaid' END AS payment_status
 FROM invoices i LEFT JOIN (SELECT invoice_id,SUM(CASE WHEN kind='refund' THEN -amount_paise ELSE amount_paise END) AS paid_paise FROM payments GROUP BY invoice_id) p ON p.invoice_id=i.id;
CREATE OR REPLACE VIEW inventory_summary AS
 SELECT i.*,COALESCE(SUM(b.quantity),0)::bigint AS total_stock,
 COALESCE(SUM(CASE WHEN b.expires_on>=CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS sellable_stock,
 COALESCE(SUM(CASE WHEN b.expires_on<CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS expired_stock,
 COALESCE(SUM(CASE WHEN b.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+60 THEN b.quantity ELSE 0 END),0)::bigint AS expiring_stock
 FROM inventory_items i LEFT JOIN inventory_batches b ON b.item_id=i.id GROUP BY i.id;
CREATE UNIQUE INDEX IF NOT EXISTS supplier_payment_reference_unique ON supplier_payments(method,reference) WHERE method<>'cash' AND reference<>'';
INSERT INTO schema_migrations(version) VALUES('004') ON CONFLICT DO NOTHING;







UPDATE patients SET phone='91'||phone WHERE length(phone)=10;
INSERT INTO schema_migrations(version) VALUES('005') ON CONFLICT DO NOTHING;





ALTER TABLE users
  ADD COLUMN IF NOT EXISTS page_access jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(page_access) = 'object');
INSERT INTO schema_migrations(version) VALUES('006') ON CONFLICT DO NOTHING;





CREATE TABLE IF NOT EXISTS refreshment_sale_requests (
  request_key uuid PRIMARY KEY,
  invoice_id bigint UNIQUE REFERENCES invoices(id)
);
INSERT INTO schema_migrations(version) VALUES('007') ON CONFLICT DO NOTHING;





ALTER TABLE clinic_settings
  ADD COLUMN IF NOT EXISTS pharmacy_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pharmacy_gstin text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pharmacy_licence text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_snapshot jsonb;
ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS owner_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS contact_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS licence_no text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS credit_days integer NOT NULL DEFAULT 0 CHECK (credit_days BETWEEN 0 AND 730),
  ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '';
ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS manufacturer text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS rack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0 CHECK (mrp_paise >= 0);
CREATE UNIQUE INDEX IF NOT EXISTS medicine_barcode_uq ON inventory_items(lower(barcode)) WHERE barcode<>'';
ALTER TABLE purchase_bill_lines
  ADD COLUMN IF NOT EXISTS free_quantity integer NOT NULL DEFAULT 0 CHECK(free_quantity>=0),
  ADD COLUMN IF NOT EXISTS discount_bps integer NOT NULL DEFAULT 0 CHECK(discount_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS gst_bps integer NOT NULL DEFAULT 0 CHECK(gst_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS discount_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gst_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_paise bigint,
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sku text NOT NULL DEFAULT '';
UPDATE purchase_bill_lines SET total_paise=quantity*cost_price_paise WHERE total_paise IS NULL;

ALTER TABLE inventory_batches DROP CONSTRAINT IF EXISTS inventory_batches_item_id_batch_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS receipt_batch_uq ON inventory_batches(purchase_bill_id,item_id,batch_no) WHERE purchase_bill_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS batch_lookup ON inventory_batches(item_id,batch_no);
ALTER TABLE inventory_batches
  ADD COLUMN IF NOT EXISTS tax_bps integer CHECK(tax_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS mrp_paise bigint CHECK(mrp_paise>=0),
  ADD COLUMN IF NOT EXISTS hsn_code text;
ALTER TABLE invoice_items
  ADD COLUMN IF NOT EXISTS batch_id bigint REFERENCES inventory_batches(id),
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS invoice_line_lookup ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS bill_time_lookup ON invoices(kind,created_at);
CREATE INDEX IF NOT EXISTS movement_ledger_idx ON stock_movements(batch_id,id);
CREATE INDEX IF NOT EXISTS dealer_history_idx ON purchase_bills(supplier_id,bill_date);
ALTER TABLE lab_tests
  ADD COLUMN IF NOT EXISTS component_ids bigint[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS list_price_paise bigint NOT NULL DEFAULT 0 CHECK(list_price_paise>=0);
ALTER TABLE lab_order_items ADD COLUMN IF NOT EXISTS package_name text NOT NULL DEFAULT '';
ALTER TABLE refreshments ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reorder_level integer NOT NULL DEFAULT 5 CHECK(reorder_level>=0);
CREATE UNIQUE INDEX IF NOT EXISTS refreshment_barcode_uq ON refreshments(lower(barcode)) WHERE barcode<>'';
CREATE TABLE IF NOT EXISTS refreshment_receipts(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 refreshment_id bigint NOT NULL REFERENCES refreshments(id),
 received integer NOT NULL CHECK(received>0),
 cost_paise bigint NOT NULL CHECK(cost_paise>=0),
 reference text NOT NULL, request_key uuid UNIQUE NOT NULL, created_by bigint NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS pharmacy_sale_requests (
 request_key uuid PRIMARY KEY, created_by bigint NOT NULL REFERENCES users(id),
 invoice_id bigint UNIQUE REFERENCES invoices(id)
);
CREATE TABLE IF NOT EXISTS pharmacy_order_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id bigint NOT NULL REFERENCES pharmacy_orders(id),
 status text NOT NULL, actor_id bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pharmacy_order_events_lookup ON pharmacy_order_events(order_id,id);

CREATE OR REPLACE VIEW inventory_summary AS
 SELECT i.id,i.sku,i.name,i.generic_name,i.kind,i.unit,i.prescription_required,
 i.selling_price_paise,i.tax_bps,i.reorder_level,i.active,i.image_url,i.description,i.home_delivery,
 COALESCE(SUM(b.quantity),0)::bigint AS total_stock,
 COALESCE(SUM(CASE WHEN b.expires_on>=CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS sellable_stock,
 COALESCE(SUM(CASE WHEN b.expires_on<CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS expired_stock,
 COALESCE(SUM(CASE WHEN b.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+60 THEN b.quantity ELSE 0 END),0)::bigint AS expiring_stock,
 i.barcode,i.hsn_code,i.manufacturer,i.category,i.pack,i.rack,i.mrp_paise,
 COALESCE((array_agg(b.selling_price_paise ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.selling_price_paise) AS next_price,
 COALESCE((array_agg(b.tax_bps ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.tax_bps) AS next_tax,
 COALESCE((array_agg(b.mrp_paise ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.mrp_paise) AS next_mrp
 FROM inventory_items i LEFT JOIN inventory_batches b ON b.item_id=i.id GROUP BY i.id;
INSERT INTO schema_migrations(version) VALUES('008') ON CONFLICT DO NOTHING;
    UPDATE clinic_settings SET name='Mahaveer Polyclinic | Demo', tagline='Training catalog only' WHERE id=1;
  END IF;
  IF (SELECT count(*) FROM schema_migrations WHERE version IN ('001','002','003','004','005','006','007','008')) <> 8 THEN
    RAISE EXCEPTION 'Schema 008 required. No demo rows imported.';
  END IF;
  CREATE TABLE IF NOT EXISTS mp8_demo_keys (
    kind text NOT NULL, tag text NOT NULL, row_id bigint NOT NULL, installed timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(kind,tag), UNIQUE(kind,row_id)
  );
  IF NOT EXISTS (SELECT 1 FROM mp8_demo_keys) THEN
    -- Inactive, unusable identities provide provenance for receipts and the clinical role for physio.
    INSERT INTO users(name,email,password_hash,role,active,must_change_password)
      VALUES ('Demo inventory import','mp8.stock@example.invalid','!disabled','inventory',false,true) RETURNING id INTO actor;
    INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES ('account','MP8-STOCK',actor);
    FOR r IN SELECT * FROM (VALUES
    ('MP8-D001', 'Dr. Ananya Rao', 'General Medicine', 'MBBS, MD', 'doctor', 3, 450),
    ('MP8-D002', 'Dr. Kiran Sethi', 'General Medicine', 'MBBS, MD', 'doctor', 10, 500),
    ('MP8-D003', 'Dr. Meera Das', 'Paediatrics', 'MBBS, DCH', 'doctor', 17, 400),
    ('MP8-D004', 'Dr. Arjun Varma', 'Cardiology', 'MBBS, DM', 'doctor', 24, 850),
    ('MP8-D005', 'Dr. Veda Kapoor', 'Dermatology', 'MBBS, MD', 'doctor', 9, 550),
    ('MP8-D006', 'Dr. Nikhil Jain', 'Orthopaedics', 'MBBS, MS', 'doctor', 16, 600),
    ('MP8-D007', 'Dr. Isha Reddy', 'Ophthalmology', 'MBBS, MS', 'doctor', 23, 450),
    ('MP8-D008', 'Dr. Dev Nair', 'ENT', 'MBBS, MS', 'doctor', 8, 500),
    ('MP8-D009', 'Dr. Saanvi Kumar', 'Obstetrics and Gynaecology', 'MBBS, MS', 'doctor', 15, 650),
    ('MP8-D010', 'Dr. Aarav Shah', 'Neurology', 'MBBS, DM', 'doctor', 22, 900),
    ('MP8-D011', 'Dr. Revathi Sen', 'Endocrinology', 'MBBS, DM', 'doctor', 7, 750),
    ('MP8-D012', 'Dr. Rohan Kulkarni', 'Gastroenterology', 'MBBS, DM', 'doctor', 14, 800),
    ('MP8-D013', 'Dr. Nandita Menon', 'Pulmonology', 'MBBS, MD', 'doctor', 21, 650),
    ('MP8-D014', 'Dr. Varun Bose', 'Nephrology', 'MBBS, DM', 'doctor', 6, 830),
    ('MP8-D015', 'Dr. Kavya Raman', 'Psychiatry', 'MBBS, MD', 'doctor', 13, 650),
    ('MP8-D016', 'Dr. Aditya Naidu', 'Urology', 'MBBS, MCh', 'doctor', 20, 850),
    ('MP8-D017', 'Dr. Leela Bhat', 'Family Medicine', 'MBBS, DNB', 'doctor', 5, 400),
    ('MP8-D018', 'Dr. Harish Pillai', 'General Surgery', 'MBBS, MS', 'doctor', 12, 650),
    ('MP8-D019', 'Dr. Nitya Roy', 'Dental Care', 'BDS', 'doctor', 19, 350),
    ('MP8-D020', 'Dr. Pranav Iyer', 'Rheumatology', 'MBBS, DM', 'doctor', 4, 780),
    ('MP8-D021', 'Dr. Divya Joshi', 'Paediatrics', 'MBBS, MD', 'doctor', 11, 525),
    ('MP8-D022', 'Dr. Siddharth Lal', 'Cardiology', 'MBBS, DNB', 'doctor', 18, 750),
    ('MP8-D023', 'Dr. Shruti Rao', 'Dermatology', 'MBBS, DNB', 'doctor', 3, 575),
    ('MP8-D024', 'Dr. Abhay Shetty', 'Orthopaedics', 'MBBS, DNB', 'doctor', 10, 650),
    ('MP8-D025', 'Dr. Tanvi Anand', 'Ophthalmology', 'MBBS, DNB', 'doctor', 17, 550),
    ('MP8-D026', 'Dr. Naveen Verma', 'ENT', 'MBBS, DNB', 'doctor', 24, 480),
    ('MP8-D027', 'Dr. Aditi Prasad', 'Obstetrics and Gynaecology', 'MBBS, DNB', 'doctor', 9, 625),
    ('MP8-D028', 'Dr. Vikram Dutta', 'Sports Medicine', 'MBBS, MD', 'doctor', 16, 650),
    ('MP8-D029', 'Dr. Sneha Chandra', 'Geriatric Medicine', 'MBBS, MD', 'doctor', 23, 565),
    ('MP8-D030', 'Dr. Akash Raju', 'Family Medicine', 'MBBS, MD', 'doctor', 8, 425),
    ('MP8-P001', 'Kavitha Nair', 'Orthopaedic Physiotherapy', 'MPT', 'physio', 15, 450),
    ('MP8-P002', 'Rahul Nanda', 'Sports Physiotherapy', 'MPT', 'physio', 22, 550),
    ('MP8-P003', 'Asha Devi', 'Neurological Physiotherapy', 'MPT', 'physio', 7, 600),
    ('MP8-P004', 'Vijay Mohan', 'Cardiopulmonary Physiotherapy', 'MPT', 'physio', 14, 525),
    ('MP8-P005', 'Preethi Babu', 'Paediatric Physiotherapy', 'MPT', 'physio', 21, 490),
    ('MP8-P006', 'Manoj Prakash', 'Geriatric Physiotherapy', 'MPT', 'physio', 6, 420),
    ('MP8-P007', 'Maya Sharma', 'Musculoskeletal Physiotherapy', 'MPT', 'physio', 13, 500),
    ('MP8-P008', 'Vivek Paul', 'Post-operative Physiotherapy', 'BPT', 'physio', 20, 410),
    ('MP8-P009', 'Namrata Bose', 'Women''s Health Physiotherapy', 'MPT', 'physio', 5, 580),
    ('MP8-P010', 'Karthik Dev', 'General Physiotherapy', 'BPT', 'physio', 12, 350)
    ) v(code,person,specialty,degree,job,years,fee)
    LOOP
      uid:=NULL;
      IF r.job='physio' THEN
        INSERT INTO users(name,email,password_hash,role,active,must_change_password)
        VALUES (r.person||' (Demo)',lower(r.code)||'@example.invalid','!disabled','physio',false,true) RETURNING id INTO uid;
        INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES ('account',r.code,uid);
      END IF;
      keytag:=r.code; n:=right(keytag,3)::integer;
      label:=left(split_part(replace(r.person,'Dr. ',''),' ',1),1)||left(split_part(replace(r.person,'Dr. ',''),' ',2),1);
      caption:=CASE WHEN r.job='physio' THEN 'PHYSIO' ELSE 'DOCTOR' END;
      shade:=tone[1+(n-1)%8]; bg:=pale[1+(n-1)%8];
      art:='data:image/svg+xml;base64,'||translate(encode(convert_to('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 220" width="280" height="220"><g font-family="Arial,sans-serif" text-anchor="middle"><rect width="280" height="220" fill="'||bg||'"/><circle cx="140" cy="95" r="65" fill="white"/><circle cx="140" cy="95" r="56" fill="'||shade||'"/><text x="140" y="111" font-weight="bold" font-size="46" fill="white">'||label||'</text><text x="140" y="188" fill="'||shade||'" font-size="14" letter-spacing="2">'||caption||' · DEMO</text></g></svg>','UTF8'),'base64'),chr(10)||chr(13),'');
      INSERT INTO doctors(user_id,name,specialization,qualification,experience_years,consultation_fee_paise,registration_no,bio,active,is_demo,image_url)
        VALUES (uid,r.person||' (Demo)',r.specialty,r.degree,r.years,r.fee*100,r.code,'Fictional profile for website tests. No real appointments.',true,false,art) RETURNING id INTO did;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES(r.job,r.code,did);
    END LOOP;
    FOR r IN SELECT * FROM (VALUES
    ('MP8-M001', 'MiraCalm Tablets', 'Paracetamol', 'Pain care', 'Strip of 10', 'Mint Grove', 38, 48, 60, 'N', 'Y', '2808800100016', 'MP8-B001', 'A-01'),
    ('MP8-M002', 'Flexora Tablets', 'Ibuprofen', 'Pain care', 'Strip of 10', 'Riverlane', 62, 77, 77, 'Y', 'Y', '2808800100023', 'MP8-B002', 'A-02'),
    ('MP8-M003', 'Tendonex Gel', 'Diclofenac gel', 'Pain care', '30 g tube', 'Oakmere', 149, 184, 94, 'Y', 'Y', '2808800100030', 'MP8-B003', 'A-03'),
    ('MP8-M004', 'SootheMint Balm', 'Menthol balm', 'Pain care', '20 g jar', 'Aster Vale', 75, 90, 111, 'N', 'N', '2808800100047', 'MP8-B004', 'A-04'),
    ('MP8-M005', 'EaseWrap Patches', 'Cooling patch', 'Pain care', 'Pack of 5', 'North Petal', 175, 215, 128, 'N', 'Y', '2808800100054', 'MP8-B005', 'A-05'),
    ('MP8-M006', 'Breeza Tablets', 'Cetirizine', 'Allergy care', 'Strip of 10', 'Fern Coast', 58, 73, 145, 'Y', 'Y', '2808800100061', 'MP8-B006', 'A-06'),
    ('MP8-M007', 'LumaClear Tablets', 'Loratadine', 'Allergy care', 'Strip of 10', 'Juniper Field', 83, 103, 71, 'Y', 'Y', '2808800100078', 'MP8-B007', 'A-07'),
    ('MP8-M008', 'AirLeaf Spray', 'Saline nasal spray', 'Respiratory care', '20 ml spray', 'Coral Ridge', 119, 144, 88, 'N', 'N', '2808800100085', 'MP8-B008', 'A-08'),
    ('MP8-M009', 'ThroatMint Lozenges', 'Honey and mint', 'Respiratory care', 'Pack of 12', 'Mint Grove', 55, 65, 105, 'N', 'Y', '2808800100092', 'MP8-B009', 'A-09'),
    ('MP8-M010', 'VentoRub Balm', 'Eucalyptus rub', 'Respiratory care', '25 g jar', 'Riverlane', 105, 130, 122, 'N', 'Y', '2808800100108', 'MP8-B010', 'A-10'),
    ('MP8-M011', 'Gastrovia Capsules', 'Omeprazole', 'Digestive care', 'Strip of 10', 'Oakmere', 94, 114, 139, 'Y', 'Y', '2808800100115', 'MP8-B011', 'B-01'),
    ('MP8-M012', 'PantoLeaf Tablets', 'Pantoprazole', 'Digestive care', 'Strip of 15', 'Aster Vale', 165, 200, 65, 'Y', 'N', '2808800100122', 'MP8-B012', 'B-02'),
    ('MP8-M013', 'Refluxia Liquid', 'Antacid suspension', 'Digestive care', '170 ml bottle', 'North Petal', 138, 168, 82, 'N', 'Y', '2808800100139', 'MP8-B013', 'B-03'),
    ('MP8-M014', 'FibreNest Powder', 'Psyllium husk', 'Digestive care', '100 g jar', 'Fern Coast', 225, 275, 99, 'N', 'Y', '2808800100146', 'MP8-B014', 'B-04'),
    ('MP8-M015', 'FloraWell Capsules', 'Probiotic blend', 'Digestive care', 'Strip of 10', 'Juniper Field', 215, 260, 116, 'N', 'Y', '2808800100153', 'MP8-B015', 'B-05'),
    ('MP8-M016', 'Rehydra Orange', 'Electrolyte mix', 'Hydration', '5 sachets', 'Coral Ridge', 110, 135, 133, 'N', 'N', '2808800100160', 'MP8-B016', 'B-06'),
    ('MP8-M017', 'AquaMint Powder', 'Lemon electrolyte mix', 'Hydration', '10 sachets', 'Mint Grove', 195, 240, 150, 'N', 'Y', '2808800100177', 'MP8-B017', 'B-07'),
    ('MP8-M018', 'Glucen Tablets', 'Metformin', 'Metabolic care', 'Strip of 15', 'Riverlane', 89, 109, 76, 'Y', 'Y', '2808800100184', 'MP8-B018', 'B-08'),
    ('MP8-M019', 'Glycoria Tablets', 'Glimepiride', 'Metabolic care', 'Strip of 10', 'Oakmere', 92, 112, 93, 'Y', 'Y', '2808800100191', 'MP8-B019', 'B-09'),
    ('MP8-M020', 'ThyraMorn Tablets', 'Levothyroxine', 'Metabolic care', '100 tablets', 'Aster Vale', 209, 254, 110, 'Y', 'N', '2808800100207', 'MP8-B020', 'B-10'),
    ('MP8-M021', 'Cardeva Tablets', 'Amlodipine', 'Heart care', 'Strip of 15', 'North Petal', 126, 156, 127, 'Y', 'Y', '2808800100214', 'MP8-B021', 'C-01'),
    ('MP8-M022', 'Telmora Tablets', 'Telmisartan', 'Heart care', 'Strip of 10', 'Fern Coast', 142, 172, 144, 'Y', 'Y', '2808800100221', 'MP8-B022', 'C-02'),
    ('MP8-M023', 'LipiTree Tablets', 'Atorvastatin', 'Heart care', 'Strip of 10', 'Juniper Field', 187, 227, 70, 'Y', 'Y', '2808800100238', 'MP8-B023', 'C-03'),
    ('MP8-M024', 'Rosva Tablets', 'Rosuvastatin', 'Heart care', 'Strip of 10', 'Coral Ridge', 225, 275, 87, 'Y', 'N', '2808800100245', 'MP8-B024', 'C-04'),
    ('MP8-M025', 'Betanor Tablets', 'Metoprolol', 'Heart care', 'Strip of 10', 'Mint Grove', 97, 117, 104, 'Y', 'Y', '2808800100252', 'MP8-B025', 'C-05'),
    ('MP8-M026', 'Daily Grove C', 'Vitamin C', 'Vitamins', '20 tablets', 'Riverlane', 159, 194, 121, 'N', 'Y', '2808800100269', 'MP8-B026', 'C-06'),
    ('MP8-M027', 'SunField D3', 'Vitamin D3', 'Vitamins', '4 capsules', 'Oakmere', 148, 183, 138, 'Y', 'Y', '2808800100276', 'MP8-B027', 'C-07'),
    ('MP8-M028', 'NeuroNest B12', 'Vitamin B12', 'Vitamins', '15 tablets', 'Aster Vale', 215, 260, 64, 'N', 'N', '2808800100283', 'MP8-B028', 'C-08'),
    ('MP8-M029', 'Everyday B Complex', 'B vitamins', 'Vitamins', '30 tablets', 'North Petal', 269, 329, 81, 'N', 'Y', '2808800100290', 'MP8-B029', 'C-09'),
    ('MP8-M030', 'Mineral Bay Zinc', 'Zinc supplement', 'Minerals', '15 tablets', 'Fern Coast', 118, 143, 98, 'N', 'Y', '2808800100306', 'MP8-B030', 'C-10'),
    ('MP8-M031', 'Calciora Plus', 'Calcium and vitamin D', 'Minerals', '30 tablets', 'Juniper Field', 310, 380, 115, 'N', 'Y', '2808800100313', 'MP8-B031', 'D-01'),
    ('MP8-M032', 'FeBloom Capsules', 'Iron and folic acid', 'Minerals', 'Strip of 15', 'Coral Ridge', 145, 175, 132, 'Y', 'N', '2808800100320', 'MP8-B032', 'D-02'),
    ('MP8-M033', 'MagneLeaf Tablets', 'Magnesium', 'Minerals', '30 tablets', 'Mint Grove', 289, 354, 149, 'N', 'Y', '2808800100337', 'MP8-B033', 'D-03'),
    ('MP8-M034', 'SoftCloud Lotion', 'Moisturiser', 'Skin care', '200 ml bottle', 'Riverlane', 325, 395, 75, 'N', 'Y', '2808800100344', 'MP8-B034', 'D-04'),
    ('MP8-M035', 'Aloemist Gel', 'Aloe vera', 'Skin care', '100 g tube', 'Oakmere', 169, 204, 92, 'N', 'Y', '2808800100351', 'MP8-B035', 'D-05'),
    ('MP8-M036', 'SolarBay Lotion', 'Mineral sunscreen', 'Skin care', '50 g tube', 'Aster Vale', 450, 550, 109, 'N', 'N', '2808800100368', 'MP8-B036', 'D-06'),
    ('MP8-M037', 'DermaRain Cream', 'Ceramides', 'Skin care', '75 g tube', 'North Petal', 365, 445, 126, 'N', 'Y', '2808800100375', 'MP8-B037', 'D-07'),
    ('MP8-M038', 'CalmPearl Lotion', 'Calamine', 'Skin care', '100 ml bottle', 'Fern Coast', 140, 170, 143, 'N', 'Y', '2808800100382', 'MP8-B038', 'D-08'),
    ('MP8-M039', 'CleanCove Wash', 'Foaming cleanser', 'Skin care', '150 ml bottle', 'Juniper Field', 280, 340, 69, 'N', 'Y', '2808800100399', 'MP8-B039', 'D-09'),
    ('MP8-M040', 'ScalpSpring Shampoo', 'Ketoconazole', 'Hair care', '100 ml bottle', 'Coral Ridge', 305, 370, 86, 'Y', 'N', '2808800100405', 'MP8-B040', 'D-10'),
    ('MP8-M041', 'RootLume Shampoo', 'Mild daily shampoo', 'Hair care', '200 ml bottle', 'Mint Grove', 245, 300, 103, 'N', 'Y', '2808800100412', 'MP8-B041', 'E-01'),
    ('MP8-M042', 'SilkDrop Serum', 'Hair serum', 'Hair care', '50 ml bottle', 'Riverlane', 335, 410, 120, 'N', 'Y', '2808800100429', 'MP8-B042', 'E-02'),
    ('MP8-M043', 'PearlMint Paste', 'Sensitive toothpaste', 'Oral care', '100 g tube', 'Oakmere', 149, 184, 137, 'N', 'Y', '2808800100436', 'MP8-B043', 'E-03'),
    ('MP8-M044', 'ClearWave Rinse', 'Alcohol-free mouthwash', 'Oral care', '250 ml bottle', 'Aster Vale', 179, 219, 63, 'N', 'N', '2808800100443', 'MP8-B044', 'E-04'),
    ('MP8-M045', 'GumSpring Gel', 'Oral gel', 'Oral care', '15 g tube', 'North Petal', 110, 135, 80, 'Y', 'Y', '2808800100450', 'MP8-B045', 'E-05'),
    ('MP8-M046', 'BlinkNest Drops', 'Lubricating eye drops', 'Eye care', '10 ml bottle', 'Fern Coast', 210, 255, 97, 'Y', 'Y', '2808800100467', 'MP8-B046', 'E-06'),
    ('MP8-M047', 'PureLid Wipes', 'Eyelid wipes', 'Eye care', 'Pack of 10', 'Juniper Field', 185, 225, 114, 'N', 'Y', '2808800100474', 'MP8-B047', 'E-07'),
    ('MP8-M048', 'FirstCloud Dressings', 'Adhesive dressings', 'First aid', 'Pack of 20', 'Coral Ridge', 75, 90, 131, 'N', 'N', '2808800100481', 'MP8-B048', 'E-08'),
    ('MP8-M049', 'ShieldCotton Roll', 'Absorbent cotton', 'First aid', '100 g pack', 'Mint Grove', 98, 118, 148, 'N', 'Y', '2808800100498', 'MP8-B049', 'E-09'),
    ('MP8-M050', 'MediWeave Gauze', 'Sterile gauze pads', 'First aid', 'Pack of 10', 'Riverlane', 125, 155, 74, 'N', 'Y', '2808800100504', 'MP8-B050', 'E-10')
    ) v(code,title,ingredient,category,pack,maker,price,mrp,qty,rx,delivery,ean,batch,rack)
    LOOP
      keytag:=r.code; n:=right(keytag,3)::integer;
      label:=split_part(r.title,' ',1); caption:='PHARMACY';
      shade:=tone[1+(n-1)%8]; bg:=pale[1+(n-1)%8];
      art:='data:image/svg+xml;base64,'||translate(encode(convert_to('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 220" width="280" height="220"><g font-family="Arial,sans-serif" text-anchor="middle"><path d="M36 45h181l26 19v124H63l-27-19Z" fill="'||shade||'"/><path fill="'||bg||'" d="M36 45h181v124H36Z"/><path fill="white" d="M36 45h181v33H36Z"/><text x="126" y="67" font-size="12" letter-spacing="2" fill="'||shade||'">'||caption||'</text><text x="126" y="117" font-weight="bold" fill="'||shade||'" font-size="22">'||label||'</text><text x="126" y="147" fill="'||shade||'" font-size="13">DEMO · '||keytag||'</text><path d="M184 124h14v44h-14Z" fill="'||shade||'" opacity=".12"/></g></svg>','UTF8'),'base64'),chr(10)||chr(13),'');
      INSERT INTO inventory_items(sku,name,generic_name,kind,unit,pack,manufacturer,category,description,barcode,rack,
        selling_price_paise,mrp_paise,tax_bps,reorder_level,home_delivery,prescription_required,image_url,active)
        VALUES (r.code,r.title||' (Demo)',r.ingredient,'medicine','pack',r.pack,r.maker,r.category,
          'Test inventory only. Names, flags and prices are illustrative. Do not dispense.',r.ean,r.rack,
          r.price*100,r.mrp*100,0,12,r.delivery='Y',r.rx='Y',art,true) RETURNING id INTO iid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('medicine',r.code,iid);
      INSERT INTO inventory_batches(item_id,batch_no,expires_on,quantity,cost_price_paise,selling_price_paise,tax_bps,mrp_paise)
        VALUES(iid,r.batch,ist_today+365+n*4,r.qty,r.price*70,r.price*100,0,r.mrp*100) RETURNING id INTO bid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('batch',r.code,bid);
      INSERT INTO stock_movements(batch_id,quantity,kind,reason,created_by)
        VALUES(bid,r.qty,'receive','MP8 demo opening stock',actor) RETURNING id INTO tid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('movement',r.code,tid);
    END LOOP;
    FOR r IN SELECT * FROM (VALUES
    ('MP8-L001', 'Complete Blood Count (CBC)', 'Haematology', 'Blood', 320, 370, 8, 'Y'),
    ('MP8-L002', 'Haemoglobin', 'Haematology', 'Blood', 110, 160, 6, 'Y'),
    ('MP8-L003', 'ESR', 'Haematology', 'Blood', 150, 200, 6, 'Y'),
    ('MP8-L004', 'Platelet Count', 'Haematology', 'Blood', 180, 230, 6, 'Y'),
    ('MP8-L005', 'Blood Group and Rh Type', 'Haematology', 'Blood', 220, 270, 12, 'N'),
    ('MP8-L006', 'Fasting Blood Glucose', 'Glucose', 'Blood', 95, 145, 4, 'Y'),
    ('MP8-L007', 'Postprandial Blood Glucose', 'Glucose', 'Blood', 110, 160, 4, 'N'),
    ('MP8-L008', 'Random Blood Glucose', 'Glucose', 'Blood', 90, 140, 4, 'Y'),
    ('MP8-L009', 'HbA1c', 'Glucose', 'Blood', 495, 545, 12, 'Y'),
    ('MP8-L010', 'Total Cholesterol', 'Lipids', 'Blood', 180, 230, 8, 'Y'),
    ('MP8-L011', 'HDL Cholesterol', 'Lipids', 'Blood', 195, 245, 8, 'Y'),
    ('MP8-L012', 'LDL Cholesterol', 'Lipids', 'Blood', 245, 295, 8, 'Y'),
    ('MP8-L013', 'Triglycerides', 'Lipids', 'Blood', 245, 295, 8, 'Y'),
    ('MP8-L014', 'Serum Creatinine', 'Kidney', 'Blood', 165, 215, 8, 'Y'),
    ('MP8-L015', 'Blood Urea', 'Kidney', 'Blood', 155, 205, 8, 'Y'),
    ('MP8-L016', 'Uric Acid', 'Kidney', 'Blood', 220, 270, 8, 'Y'),
    ('MP8-L017', 'Urine Routine Examination', 'Urinalysis', 'Urine', 180, 230, 6, 'N'),
    ('MP8-L018', 'Urine Albumin', 'Urinalysis', 'Urine', 295, 345, 12, 'N'),
    ('MP8-L019', 'Total Bilirubin', 'Liver', 'Blood', 180, 230, 8, 'Y'),
    ('MP8-L020', 'ALT (SGPT)', 'Liver', 'Blood', 195, 245, 8, 'Y'),
    ('MP8-L021', 'AST (SGOT)', 'Liver', 'Blood', 195, 245, 8, 'Y'),
    ('MP8-L022', 'Serum Albumin', 'Liver', 'Blood', 220, 270, 8, 'Y'),
    ('MP8-L023', 'Thyroid Stimulating Hormone (TSH)', 'Thyroid', 'Blood', 310, 360, 12, 'Y'),
    ('MP8-L024', 'Free T3', 'Thyroid', 'Blood', 360, 410, 12, 'N'),
    ('MP8-L025', 'Free T4', 'Thyroid', 'Blood', 370, 420, 12, 'Y'),
    ('MP8-L026', 'Vitamin D - 25 Hydroxy', 'Vitamins', 'Blood', 975, 1025, 24, 'Y'),
    ('MP8-L027', 'Vitamin B12', 'Vitamins', 'Blood', 720, 770, 24, 'Y'),
    ('MP8-L028', 'Serum Calcium', 'Minerals', 'Blood', 230, 280, 8, 'Y'),
    ('MP8-L029', 'Ferritin', 'Iron studies', 'Blood', 680, 730, 24, 'Y'),
    ('MP8-L030', 'C-Reactive Protein (CRP)', 'Inflammation', 'Blood', 465, 515, 12, 'N')
    ) v(code,title,category,sample,price,mrp,hours,home)
    LOOP
      keytag:=r.code; n:=right(keytag,3)::integer;
      label:=upper(left(r.category,3)); caption:='LAB TEST';
      shade:=tone[1+(n-1)%8]; bg:=pale[1+(n-1)%8];
      art:='data:image/svg+xml;base64,'||translate(encode(convert_to('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 220" width="280" height="220"><g font-family="Arial,sans-serif" text-anchor="middle"><circle cx="140" cy="110" fill="'||bg||'" r="96"/><rect x="105" y="41" width="70" height="137" rx="32" fill="white"/><rect x="112" y="79" width="56" height="92" rx="27" fill="'||shade||'"/><rect x="98" y="36" width="84" height="30" rx="7" fill="'||shade||'"/><text x="140" y="135" font-size="21" fill="white" font-weight="bold">'||label||'</text></g></svg>','UTF8'),'base64'),chr(10)||chr(13),'');
      INSERT INTO lab_tests(code,name,category,sample_type,turnaround_hours,preparation,price_paise,list_price_paise,home_collection,image_url,active)
        VALUES (r.code,r.title||' (Demo)',r.category,r.sample,r.hours,'Demo entry. Ask the laboratory for actual instructions.',
          r.price*100,r.mrp*100,r.home='Y',art,true) RETURNING id INTO tid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('test',r.code,tid);
    END LOOP;
    FOR r IN SELECT * FROM (VALUES
    ('MP8-R001', 'Mineral Water 500 ml', 'Water', 15, 60, '2808800200013'),
    ('MP8-R002', 'Mineral Water 1 L', 'Water', 25, 79, '2808800200020'),
    ('MP8-R003', 'Sparkling Water 300 ml', 'Water', 40, 98, '2808800200037'),
    ('MP8-R004', 'Tender Coconut Water', 'Cold drinks', 55, 117, '2808800200044'),
    ('MP8-R005', 'Fresh Lime Drink', 'Cold drinks', 35, 136, '2808800200051'),
    ('MP8-R006', 'Mango Juice', 'Juices', 50, 155, '2808800200068'),
    ('MP8-R007', 'Apple Juice', 'Juices', 55, 73, '2808800200075'),
    ('MP8-R008', 'Orange Juice', 'Juices', 60, 92, '2808800200082'),
    ('MP8-R009', 'Guava Juice', 'Juices', 45, 111, '2808800200099'),
    ('MP8-R010', 'Pomegranate Juice', 'Juices', 75, 130, '2808800200105'),
    ('MP8-R011', 'Buttermilk', 'Dairy', 25, 149, '2808800200112'),
    ('MP8-R012', 'Sweet Lassi', 'Dairy', 45, 67, '2808800200129'),
    ('MP8-R013', 'Rose Milk', 'Dairy', 45, 86, '2808800200136'),
    ('MP8-R014', 'Chocolate Milk', 'Dairy', 50, 105, '2808800200143'),
    ('MP8-R015', 'Plain Yoghurt Cup', 'Dairy', 35, 124, '2808800200150'),
    ('MP8-R016', 'Filter Coffee', 'Hot drinks', 30, 143, '2808800200167'),
    ('MP8-R017', 'Masala Tea', 'Hot drinks', 20, 61, '2808800200174'),
    ('MP8-R018', 'Ginger Tea', 'Hot drinks', 25, 80, '2808800200181'),
    ('MP8-R019', 'Lemon Tea', 'Hot drinks', 25, 99, '2808800200198'),
    ('MP8-R020', 'Hot Chocolate', 'Hot drinks', 55, 118, '2808800200204'),
    ('MP8-R021', 'Oat Biscuits', 'Biscuits', 30, 137, '2808800200211'),
    ('MP8-R022', 'Salt Crackers', 'Biscuits', 20, 156, '2808800200228'),
    ('MP8-R023', 'Millet Cookies', 'Biscuits', 40, 74, '2808800200235'),
    ('MP8-R024', 'Whole Wheat Rusk', 'Biscuits', 25, 93, '2808800200242'),
    ('MP8-R025', 'Roasted Peanuts', 'Snacks', 25, 112, '2808800200259'),
    ('MP8-R026', 'Roasted Chana', 'Snacks', 25, 131, '2808800200266'),
    ('MP8-R027', 'Mixed Nuts', 'Snacks', 65, 150, '2808800200273'),
    ('MP8-R028', 'Puffed Rice Mix', 'Snacks', 35, 68, '2808800200280'),
    ('MP8-R029', 'Granola Bar', 'Snacks', 50, 87, '2808800200297'),
    ('MP8-R030', 'Banana Chips', 'Snacks', 40, 106, '2808800200303')
    ) v(code,title,category,price,qty,ean)
    LOOP
      keytag:=r.code; n:=right(keytag,3)::integer;
      label:=split_part(r.title,' ',1); caption:='CAFÉ';
      shade:=tone[1+(n-1)%8]; bg:=pale[1+(n-1)%8];
      art:='data:image/svg+xml;base64,'||translate(encode(convert_to('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 220" width="280" height="220"><g font-family="Arial,sans-serif" text-anchor="middle"><rect x="53" y="12" width="174" height="195" rx="18" fill="'||bg||'"/><path d="M55 49h170M55 172h170" stroke="'||shade||'" stroke-width="18"/><circle cx="140" cy="89" r="26" fill="'||shade||'"/><text x="140" y="95" fill="white" font-weight="bold" font-size="18">'||caption||'</text><text x="140" y="143" fill="'||shade||'" font-weight="bold" font-size="23">'||label||'</text></g></svg>','UTF8'),'base64'),chr(10)||chr(13),'');
      INSERT INTO refreshments(name,category,price_paise,stock,barcode,reorder_level,active,image_url)
        VALUES(r.title||' (Demo)',r.category,r.price*100,r.qty,r.ean,12,true,art) RETURNING id INTO rid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('refreshment',r.code,rid);
      INSERT INTO refreshment_receipts(refreshment_id,received,cost_paise,reference,request_key,created_by)
        VALUES(rid,r.qty,r.price*65,'MP8 demo opening stock '||r.code,gen_random_uuid(),actor) RETURNING id INTO tid;
      INSERT INTO mp8_demo_keys(kind,tag,row_id) VALUES('receipt',r.code,tid);
    END LOOP;
  END IF;
  IF (SELECT count(*) FROM mp8_demo_keys WHERE kind IN ('medicine','refreshment','doctor','physio','test'))<>150 THEN
    RAISE EXCEPTION 'Incomplete demo registry. Inspect the test schema before retrying.';
  END IF;
  -- Repeat imports never replenish stock. Only extend the calendar. Dates are in IST.
  WITH wanted AS (
    SELECT k.row_id AS clinician,((ist_today+g.day_no)+h.tm) AT TIME ZONE 'Asia/Kolkata' AS atime
    FROM mp8_demo_keys k CROSS JOIN generate_series(0,7) g(day_no)
    CROSS JOIN (VALUES (time '09:00'),(time '10:30'),(time '14:00'),(time '17:30')) h(tm)
    WHERE k.kind IN ('doctor','physio')
  ), added AS (
    INSERT INTO doctor_slots(doctor_id,starts_at,ends_at)
    SELECT clinician,atime,atime+interval '20 minutes' FROM wanted w
    WHERE atime>now() AND NOT EXISTS (
       SELECT 1 FROM doctor_slots s WHERE s.doctor_id=w.clinician AND s.starts_at<w.atime+interval '20 minutes' AND s.ends_at>w.atime)
    ON CONFLICT DO NOTHING RETURNING id
  )
  INSERT INTO mp8_demo_keys(kind,tag,row_id) SELECT 'visit_slot',id::text,id FROM added;
  WITH wanted AS (
    SELECT ((ist_today+g.day_no)+h.tm) AT TIME ZONE 'Asia/Kolkata' AS atime
    FROM generate_series(0,7) g(day_no)
    CROSS JOIN (VALUES (time '07:00'),(time '09:00'),(time '11:00')) h(tm)
  ), added AS (
    INSERT INTO collection_slots(starts_at,ends_at,capacity)
    SELECT atime,atime+interval '30 minutes',6 FROM wanted w
    WHERE atime>now() AND NOT EXISTS (
       SELECT 1 FROM collection_slots s WHERE s.starts_at<w.atime+interval '30 minutes' AND s.ends_at>w.atime)
    ON CONFLICT DO NOTHING RETURNING id
  )
  INSERT INTO mp8_demo_keys(kind,tag,row_id) SELECT 'lab_slot',id::text,id FROM added;
END
$mp008$;

-- Current demo rows and remaining stock, using only IDs recorded by the installer.
WITH k AS (SELECT * FROM mahaveer_demo_008.mp8_demo_keys),
 m AS (SELECT i.* FROM mahaveer_demo_008.inventory_summary i JOIN k ON k.kind='medicine' AND k.row_id=i.id WHERE i.active AND i.kind='medicine'),
 f AS (SELECT r.* FROM mahaveer_demo_008.refreshments r JOIN k ON k.kind='refreshment' AND k.row_id=r.id WHERE r.active),
 c AS (SELECT d.*,k.kind FROM mahaveer_demo_008.doctors d JOIN k ON k.kind IN ('doctor','physio') AND k.row_id=d.id WHERE d.active AND NOT d.is_demo),
 l AS (SELECT t.id FROM mahaveer_demo_008.lab_tests t JOIN k ON k.kind='test' AND k.row_id=t.id WHERE t.active AND cardinality(t.component_ids)=0)
SELECT (SELECT count(*) FROM m) AS medicines,
 (SELECT count(*) FROM l) AS lab_tests,
 (SELECT count(*) FROM c WHERE kind='doctor') AS doctors,
 (SELECT count(*) FROM c WHERE kind='physio' AND specialization ILIKE '%physio%') AS physios,
 (SELECT count(*) FROM f) AS refreshments,
 (SELECT count(*) FROM m)+(SELECT count(*) FROM l)+(SELECT count(*) FROM c)+(SELECT count(*) FROM f) AS total,
 (SELECT min(sellable_stock) FROM m) AS min_medicine,
 (SELECT min(stock) FROM f) AS min_refreshment,
 (SELECT sum(sellable_stock) FROM m) AS medicine_units,
 (SELECT sum(stock) FROM f) AS refreshment_units,
 (SELECT count(*) FROM mahaveer_demo_008.doctor_slots s JOIN k ON k.kind='visit_slot' AND k.row_id=s.id WHERE s.available AND s.starts_at>now()) AS future_visits,
 (SELECT count(*) FROM mahaveer_demo_008.collection_slots s JOIN k ON k.kind='lab_slot' AND k.row_id=s.id WHERE s.active AND s.starts_at>now()) AS future_collections;
