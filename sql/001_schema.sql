BEGIN;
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
COMMIT;
