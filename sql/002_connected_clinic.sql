BEGIN;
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
COMMIT;
