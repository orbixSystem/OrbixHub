-- 0064 — Adiciona status "garantia" à OS (aditivo, idempotente)
-- Cliente retornou sob garantia: a OS sai de "entregue" para "garantia",
-- e de lá segue para "em_execucao" (reparo) ou "cancelada" (improcedente).

ALTER TABLE service_order DROP CONSTRAINT IF EXISTS service_order_status_chk;
ALTER TABLE service_order ADD CONSTRAINT service_order_status_chk
  CHECK (status IN ('aberta','aguardando_aprovacao','aprovada','em_execucao',
                    'aguardando_pecas','pendente','sem_conserto','concluida',
                    'a_receber','entregue','garantia','cancelada'));
