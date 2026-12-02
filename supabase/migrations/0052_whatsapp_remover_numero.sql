-- ============================================================
-- Remover um número de WhatsApp falhava em silêncio quando ele estava em
-- alguma campanha (ou tinha templates): as chaves estrangeiras não diziam o
-- que fazer na exclusão, então o banco recusava. A tela escondia o número,
-- mas ele continuava no banco como "conectado", já desligado na Evolution,
-- e a fila seguia tentando enviar por ele.
--
-- Agora a exclusão solta o vínculo: a campanha fica sem número (a tela pede
-- para escolher outro) e os templates ficam sem instância.
-- ============================================================

alter table dispatch_campaigns drop constraint if exists dispatch_campaigns_instance_id_fkey;
alter table dispatch_campaigns
    add constraint dispatch_campaigns_instance_id_fkey
    foreign key (instance_id) references whatsapp_instances(id) on delete set null;

alter table message_templates drop constraint if exists message_templates_instance_id_fkey;
alter table message_templates
    add constraint message_templates_instance_id_fkey
    foreign key (instance_id) references whatsapp_instances(id) on delete set null;

alter table oficial_connection_requests drop constraint if exists oficial_connection_requests_instance_id_fkey;
alter table oficial_connection_requests
    add constraint oficial_connection_requests_instance_id_fkey
    foreign key (instance_id) references whatsapp_instances(id) on delete set null;
