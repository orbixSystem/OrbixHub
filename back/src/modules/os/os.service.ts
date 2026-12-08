import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { AuthUser } from '../../common/auth/auth.types';
import { TenantContext } from '../../common/database/tenant-context';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../common/audit/audit.service';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../common/storage/storage.provider';
import { CustomersService } from '../customers/customers.service';
import { VocabularyService } from '../../verticals/vocabulary.service';
import { TenancyService } from '../tenancy/tenancy.service';
import { InventoryService } from '../inventory/inventory.service';
import { MessagesService } from '../messages/messages.service';
import { IamService } from '../iam/iam.service';
import { CashierService } from '../cashier/cashier.service';
import { OrderLockRegistry } from './order-lock.registry';
import { OsRepository } from './os.repository';
import {
  ChangeStatusDto,
  CreateOrderDto,
  ListOrdersQueryDto,
  OS_STATUSES,
  OsStatus,
  UpdateOrderDto,
} from './dto/order.dto';
import { CreateItemDto, UpdateItemDto } from './dto/item.dto';
import { CreateNoteDto } from './dto/note.dto';
import {
  CreateTemplateDto,
  ListTemplatesQueryDto,
  TemplateItemDto,
  UpdateTemplateDto,
} from './dto/template.dto';
import type { CreateTemplateItemData, OsSyncEntity } from './os.repository';
import {
  OS_CHANGED_EVENT,
  type OsChangedEvent,
  type OsChangeKind,
} from './os.events';
import {
  isIdUniqueViolation,
  isUniqueViolation,
} from '../../common/database/prisma-errors';
import { criarComNumeroSequencial } from '../../common/database/numero-sequencial';
import {
  clampChangedSinceLimit,
  type ChangedSincePage,
} from '../../common/database/changed-since';

const DEFAULT_PAGE_SIZE = 20;

/** Subset do arquivo multer (memory storage) usado no upload de fotos. */
export interface UploadedImage {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname?: string;
}

/**
 * Rótulos de status: PISO, não fonte de verdade.
 *
 * O texto real vem do pacote da vertical do tenant (`vocab('os.status.*')`) —
 * é por isso que a oficina lê "Veículo entregue" e a clínica lê "Serviço
 * entregue" sem nenhum `if` de nicho aqui. Este mapa só cobre o caso de o
 * vocabulário não responder por uma chave, para a timeline nunca ficar com o
 * status cru na tela.
 */
const STATUS_LABELS_FALLBACK: Record<OsStatus, string> = {
  aberta: 'OS aberta',
  aguardando_aprovacao: 'Aguardando aprovação',
  aprovada: 'Orçamento aprovado',
  em_execucao: 'Em execução',
  aguardando_pecas: 'Aguardando peças',
  pendente: 'Pendente',
  sem_conserto: 'Sem conserto',
  concluida: 'Serviço concluído',
  a_receber: 'A receber',
  entregue: 'Serviço entregue',
  garantia: 'Em garantia',
  cancelada: 'OS cancelada',
};

/** Chave do status no vocabulário da vertical. */
export const statusVocabKey = (status: string): string => `os.status.${status}`;

const toNum = (d: Prisma.Decimal | number | null | undefined): number =>
  d == null ? 0 : typeof d === 'number' ? d : d.toNumber();

/** Datas ISO → Date | null (undefined preserva "não mexer"). */
const toDate = (v: string | undefined): Date | null | undefined =>
  v === undefined ? undefined : v ? new Date(v) : null;

/** Data PT-BR (dd/MM/yyyy) para mensagens de timeline visíveis ao cliente. */
const formatBrDate = (d: Date): string => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
};

/** Status em que a OS consome estoque (peça está/foi usada). */
const CONSUMING_STATUSES = new Set<OsStatus>([
  'em_execucao',
  'concluida',
  'a_receber',
  'entregue',
]);
const consumes = (status: string): boolean =>
  CONSUMING_STATUSES.has(status as OsStatus);

/**
 * Máquina de estados do workflow da OS (FSM pura). Cada chave lista os destinos
 * válidos. Nenhum estado é beco sem saída: todo estado fechado sai por
 * **reabertura**, que é privilegiada (gated por `os.approve`) — `cancelada` volta
 * para `aberta`, `concluida`/`entregue` voltam para `em_execucao`.
 *
 * Uma OS finalizada com erro (peça errada, valor errado, cliente errado) existia
 * sem conserto até 31/08/2026: `entregue` não tinha destino nenhum. Corrigir
 * exigia abrir OUTRA OS, o que dobra o histórico do carro e o faturamento.
 */
const TRANSITIONS: Record<OsStatus, OsStatus[]> = {
  aberta: ['aguardando_aprovacao', 'em_execucao', 'pendente', 'cancelada'],
  aguardando_aprovacao: ['aprovada', 'aberta', 'cancelada'],
  aprovada: ['em_execucao', 'aguardando_pecas', 'cancelada'],
  em_execucao: [
    'concluida',
    'aguardando_pecas',
    'pendente',
    'sem_conserto',
    'cancelada',
  ],
  aguardando_pecas: ['em_execucao', 'cancelada'],
  pendente: ['aberta', 'cancelada'],
  sem_conserto: ['entregue', 'cancelada'],
  concluida: ['a_receber', 'entregue', 'em_execucao'],
  a_receber: ['entregue', 'em_execucao'],
  entregue: ['garantia', 'em_execucao'],
  garantia: ['em_execucao', 'cancelada'],
  cancelada: ['aberta'],
};

/**
 * Reabertura: volta de um estado fechado para o trabalho. Exige `os.approve` e,
 * quando vem de uma OS finalizada, que nenhum outro módulo tenha documento
 * amarrado a ela (ver `OrderLockRegistry`).
 *
 * `a_receber` entrou na lista depois: ela é OS finalizada esperando pagamento,
 * e voltar dela para `em_execucao` é reabrir igual às outras. Enquanto ficou de
 * fora, `concluida → a_receber → em_execucao` era um caminho que devolvia uma
 * OS fechada ao trabalho **sem exigir `os.approve` e sem passar pela trava de
 * nota fiscal** — e de lá dava até para cancelá-la, coisa que a FSM proíbe
 * diretamente.
 *
 * `concluida`/`a_receber`/`entregue` reabrem em `em_execucao` — e NÃO em `aberta` — de
 * propósito: os três consomem estoque (ver `CONSUMING_STATUSES`), então reabrir
 * não devolve peça à prateleira nem tenta baixá-la de novo. Reabrir em `aberta`
 * faria o estoque ir e voltar a cada correção, e uma peça vendida no meio do
 * caminho deixaria a baixa de volta falhando em silêncio.
 */
const REABREM_EM_EXECUCAO: ReadonlySet<OsStatus> = new Set([
  'concluida',
  'a_receber',
  'entregue',
]);

const isReopen = (from: OsStatus, to: OsStatus): boolean =>
  (from === 'cancelada' && to === 'aberta') ||
  (from === 'entregue' && to === 'garantia') ||
  (REABREM_EM_EXECUCAO.has(from) && to === 'em_execucao');

/**
 * Estados terminais: a OS não aceita edição de conteúdo (itens, fotos, notas,
 * cabeçalho) enquanto estiver neles. Não são becos sem saída — voltam a ser
 * editáveis pela reabertura (ver [isReopen]). `sem_conserto` é terminal (só
 * sai para entregue/cancelada).
 */
const TERMINAL_STATUSES = new Set<OsStatus>([
  'cancelada',
  'entregue',
  'sem_conserto',
]);

@Injectable()
export class OsService {
  private readonly logger = new Logger(OsService.name);

  constructor(
    private readonly tenant: TenantContext,
    private readonly repo: OsRepository,
    private readonly audit: AuditService,
    private readonly customers: CustomersService,
    private readonly inventory: InventoryService,
    private readonly messages: MessagesService,
    private readonly iam: IamService,
    // "Aponta, não invade": o pagamento é de OUTRO módulo (Caixa) — só via
    // service público por id; a OS nunca lê/escreve as tabelas do caixa.
    private readonly cashier: CashierService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    private readonly events: EventEmitter2,
    // Vocabulário do nicho: o rótulo do status muda por vertical. O nicho vem da
    // Tenancy (dona da tabela `tenant`), o texto vem do pacote.
    private readonly vocabulary: VocabularyService,
    private readonly tenancy: TenancyService,
    // Impedimentos que OUTROS módulos têm sobre esta OS (hoje: nota fiscal
    // ativa). A OS pergunta ao registro; nunca lê a tabela deles.
    private readonly orderLocks: OrderLockRegistry,
  ) {}

  /**
   * Rótulo do status na língua do nicho do tenant. Resolvido FORA de qualquer
   * transação — quem chama já traz o texto pronto para dentro dela.
   */
  private async statusLabel(
    tenantId: string,
    status: OsStatus,
  ): Promise<string> {
    const vertical = await this.tenancy.getTenantVertical(tenantId);
    return (
      this.vocabulary.texto(vertical, statusVocabKey(status)) ??
      STATUS_LABELS_FALLBACK[status]
    );
  }

  /**
   * Avisa que a OS mudou (push em tempo real). Chamar SEMPRE fora de transação —
   * o listener do realtime não pode segurar o pool. best-effort: falha de
   * emissão nunca quebra a operação que já foi persistida.
   */
  private emitOsChanged(tenantId: string, orderId: string, kind: OsChangeKind) {
    try {
      const evt: OsChangedEvent = { tenantId, orderId, kind };
      this.events.emit(OS_CHANGED_EVENT, evt);
    } catch (e) {
      this.logger.warn(
        `Falha ao emitir ${OS_CHANGED_EVENT}: ${(e as Error).message}`,
      );
    }
  }

  /** Limite de tamanho do upload de foto (~8 MB). */
  private static readonly MAX_PHOTO_BYTES = 8 * 1024 * 1024;

  /**
   * Cria o veículo pedido no corpo da OS, para o cliente informado. Só cria se
   * o tenant usa objetos — do contrário a OS fica só com o cliente (o mesmo
   * corpo serve a verticais sem veículo). "Aponta, não invade": vai pelo
   * service público do módulo de clientes.
   */
  private async createSubjectFor(
    user: AuthUser,
    customerId: string,
    dto: CreateOrderDto,
  ): Promise<{ id: string; label: string | null } | null> {
    const config = await this.customers.getConfig(user.tenantId);
    if (!config.usaSubjects) {
      this.logger.warn(
        `OS criada sem veículo: tenant ${user.tenantId} não usa objetos (usaSubjects=false).`,
      );
      return null;
    }
    const subject = await this.customers.createSubject(user, customerId, {
      identifier: dto.newSubjectIdentifier?.trim() || undefined,
      tipo: dto.newSubjectTipo?.trim() || undefined,
      marca: dto.newSubjectMarca?.trim() || undefined,
      modelo: dto.newSubjectModelo?.trim() || undefined,
      numeroSerie: dto.newSubjectNumeroSerie?.trim() || undefined,
      attributes: dto.newSubjectAttributes,
      plateData: dto.newSubjectPlateData,
    });
    return {
      id: subject.id,
      label: subject.label || subject.identifier || null,
    };
  }

  // ===================== Orders =====================
  async createOrder(user: AuthUser, dto: CreateOrderDto) {
    // "Aponta, não invade": resolve via service público + snapshot (não toca a tabela alheia).
    // Cada chamada ao CustomersService roda na PRÓPRIA withTenantTx — chame-as
    // SEQUENCIALMENTE e ANTES da tx da OS (nunca aninhe; aninhar esgota o pool).
    let customer: { id: string; name: string };
    let subjectId: string | null = null;
    let subjectLabel: string | null = null;

    // Veículo novo pedido no corpo (vale tanto para cliente novo quanto para
    // cliente existente que ainda não tem nenhum cadastrado).
    const wantsSubject =
      !!dto.newSubjectIdentifier?.trim() ||
      !!dto.newSubjectTipo?.trim() ||
      !!dto.newSubjectMarca?.trim() ||
      !!dto.newSubjectModelo?.trim() ||
      !!dto.newSubjectNumeroSerie?.trim() ||
      (dto.newSubjectAttributes != null &&
        Object.keys(dto.newSubjectAttributes).length > 0);

    if (dto.customerId) {
      // Caminho "cliente existente": ponteiro + snapshot.
      customer = await this.customers.getCustomer(user, dto.customerId);
      if (dto.subjectId) {
        const subject = await this.customers.getSubject(user, dto.subjectId);
        subjectId = subject.id;
        subjectLabel = subject.label || subject.identifier || null;
      } else if (wantsSubject) {
        // Cliente já existe mas não tinha veículo: cadastra na hora.
        const created = await this.createSubjectFor(user, customer.id, dto);
        subjectId = created?.id ?? null;
        subjectLabel = created?.label ?? null;
      }
    } else if (dto.newCustomerName?.trim()) {
      // Caminho "cliente novo na hora": cria o cliente (e o veículo) via service público.
      customer = await this.customers.createCustomer(user, {
        name: dto.newCustomerName.trim(),
        phone: dto.newCustomerPhone.trim(),
      });
      if (wantsSubject) {
        const created = await this.createSubjectFor(user, customer.id, dto);
        subjectId = created?.id ?? null;
        subjectLabel = created?.label ?? null;
      }
    } else {
      throw new BadRequestException(
        'Informe um cliente existente ou os dados de um novo cliente (nome).',
      );
    }

    const order = await criarComNumeroSequencial(
      () =>
        this.tenant.withTenantTx(async () => {
          const n = (await this.repo.maxOrderNumber()) + 1;
          const number = `OS-${String(n).padStart(4, '0')}`;
          const created = await this.repo.createOrder(user.tenantId, {
            id: dto.id,
            number,
            customer_id: customer.id,
            customer_name: customer.name,
            subject_id: subjectId,
            subject_label: subjectLabel,
            status: 'aberta',
            opened_by: user.userId,
            assigned_to: dto.assignedTo ?? null,
            complaint: dto.complaint?.trim() || null,
            diagnosis: dto.diagnosis?.trim() || null,
            scheduled_start: dto.scheduledStart
              ? new Date(dto.scheduledStart)
              : null,
            scheduled_end: dto.scheduledEnd ? new Date(dto.scheduledEnd) : null,
            // Nasce sem itens: o desconto fica gravado e entra no total assim
            // que o primeiro item chega (recomputeTotal).
            discount: dto.discount ?? 0,
          });
          // Evento de abertura — mesma tx (createEvent usa o cliente tx-scoped).
          await this.repo.createEvent(user.tenantId, created.id, {
            kind: 'created',
            message: 'OS aberta',
            statusSnapshot: 'aberta',
            visiblePublic: true,
            createdBy: user.userId,
          });
          return created;
        }),
      {
        // PK duplicada (replay offline com id) ≠ nº da OS duplicado (corrida do
        // uq_service_order_tenant_number). Sob RLS o meta.target vem null —
        // quando o detalhe não aponta a PK, confirmamos com uma leitura por id
        // em nova tx (id existe no tenant ⇒ conflito de id).
        //
        // Conflito de id é definitivo: repetir só repetiria. Colisão de número
        // agora é REPETIDA — antes virava erro cru na cara de quem abriu a OS
        // meio segundo depois do colega.
        ehConflitoDeId: async (e) => {
          if (!dto.id) return false;
          const idTaken =
            isIdUniqueViolation(e) ||
            (await this.tenant.withTenantTx(() =>
              this.repo.findOrderById(dto.id as string),
            )) != null;
          if (idTaken) {
            throw new ConflictException('Registro já existe (id duplicado).');
          }
          return false;
        },
      },
    );
    // audit FORA do tx (audit.log abre sua própria transação; aninhar esgota o pool).
    await this.audit.log(user.tenantId, user.userId, 'os_create', order.id);

    // Cria a conversa (chat) da OS via service público do módulo genérico `messages`
    // ("aponta, não invade": passamos só o id da OS como ref_id; não tocamos a tabela).
    // SEQUENCIAL e FORA da tx da OS (createConversation abre a própria via
    // runWithTenant). best-effort: falha de mensageria NUNCA bloqueia a criação da OS.
    try {
      await this.messages.createConversation(user.tenantId, {
        refType: 'os',
        refId: order.id,
        title: order.customer_name,
        refLabel: order.number, // ex.: 'OS-0001' — distingue clientes homônimos
      });
    } catch (e) {
      this.logger.warn(
        `Falha ao criar conversa da OS ${order.id}: ${(e as Error).message}`,
      );
    }
    return order;
  }

  async listOrders(user: AuthUser, query: ListOrdersQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
    const { items, total } = await this.tenant.withTenantTx(() =>
      this.repo.listOrders({
        q: query.q?.trim() || undefined,
        status: query.status,
        statuses: query.statuses
          ?.split(',')
          .filter((s): s is OsStatus => OS_STATUSES.includes(s as OsStatus)),
        customerId: query.customerId,
        assignedTo: query.assignedTo,
        sort: query.sort,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    );
    // Tag de pagamento na listagem: status DERIVADO do caixa em UMA chamada batch
    // (evita N+1). Caixa Noop ⇒ todas `a_receber`. "Aponta, não invade".
    const summaries = await this.cashier.getPaymentSummaryBatch(
      user.tenantId,
      items.map((o) => ({ id: o.id, total: toNum(o.total) })),
    );
    // Expõe o resumo COMPLETO (total/pago/saldo), não só a tag: o controle de
    // fiado precisa do saldo em aberto e o batch já o calculou. Simétrico ao
    // detalhe (`getOrderOrThrow`), que sempre devolveu `payment`.
    const enriched = items.map((o) => ({
      ...o,
      payment: summaries.get(o.id) ?? null,
      payment_status: (summaries.get(o.id)?.status ?? 'a_receber') as string,
    }));
    return { items: enriched, total, page, pageSize };
  }

  async getOrderOrThrow(id: string, tenantId?: string) {
    const result = await this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(id);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      // Timeline (mais recente no topo) + fotos embutidas no detalhe — front pega em 1 chamada.
      const [events, photos] = await Promise.all([
        this.repo.listEvents(id),
        this.repo.listPhotos(id),
      ]);
      return { order, events, photos };
    });
    // Resumo de pagamento derivado do caixa (fora da tx da OS — o caixa abre a
    // própria via). Caixa Noop ⇒ `a_receber`. `fiscal_status` é snapshot do Fiscal.
    const tid = tenantId ?? result.order.tenant_id;
    const payment = await this.cashier.getPaymentSummary(
      tid,
      id,
      toNum(result.order.total),
    );
    // Conversa da OS via service público do `messages` ("aponta, não invade") —
    // find-or-create idempotente, mesmo padrão do fluxo público (os-public).
    // best-effort: falha de mensageria nunca quebra o detalhe da OS.
    let conversationId: string | null = null;
    try {
      const conv =
        (await this.messages.findByRef(tid, 'os', id)) ??
        (await this.messages.createConversation(tid, {
          refType: 'os',
          refId: id,
          title: result.order.customer_name,
          refLabel: result.order.number,
        }));
      conversationId = conv.id;
    } catch (e) {
      this.logger.warn(
        `Falha ao resolver conversa da OS ${id}: ${(e as Error).message}`,
      );
    }
    // Resolve o nome do responsável via IAM (fora da tx — mesmo padrão do
    // os-public.service). best-effort: falha não quebra o detalhe da OS.
    let assignedToName: string | null = null;
    if (result.order.assigned_to) {
      try {
        assignedToName = await this.iam.resolveMemberName(
          tid,
          result.order.assigned_to,
        );
      } catch (e) {
        this.logger.warn(
          `Falha ao resolver nome do responsável da OS ${id}: ${(e as Error).message}`,
        );
      }
    }
    return {
      ...result.order,
      events: result.events,
      photos: result.photos,
      payment,
      // Campo flat espelhando `payment.status` — uniformiza com a listagem
      // (a tag de pagamento no front lê sempre `payment_status`).
      payment_status: payment.status,
      // Atalho staff → thread do chat desta OS (front: botão "Mensagens").
      conversation_id: conversationId,
      // Nome legível do responsável — o UUID fica em `assigned_to` para edição;
      // este campo é só para exibição (detalhe e PDF).
      assigned_to_name: assignedToName,
    };
  }

  /**
   * Cabeçalho da OS + itens para consumo por OUTRO módulo (ex.: `invoice`) via
   * service público — "aponta, não invade": o chamador guarda só o id e busca
   * aqui, sem tocar as tabelas da OS. Não inclui timeline/fotos (não são fiscais).
   */
  async getOrderWithItems(id: string) {
    return this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(id);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      const items = await this.repo.listItems(id);
      return { order, items };
    });
  }

  async updateOrder(user: AuthUser, id: string, dto: UpdateOrderDto) {
    const order = await this.tenant.withTenantTx(async () => {
      const existing = await this.repo.findOrderById(id);
      if (!existing || existing.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      this.assertEditable(existing);
      const data: Record<string, unknown> = {};
      if (dto.complaint !== undefined)
        data.complaint = dto.complaint.trim() || null;
      if (dto.diagnosis !== undefined)
        data.diagnosis = dto.diagnosis.trim() || null;
      if (dto.scheduledStart !== undefined)
        data.scheduled_start = toDate(dto.scheduledStart);
      if (dto.scheduledEnd !== undefined)
        data.scheduled_end = toDate(dto.scheduledEnd);
      if (dto.assignedTo !== undefined) data.assigned_to = dto.assignedTo;
      if (dto.discount !== undefined) data.discount = dto.discount;
      await this.repo.updateOrder(id, data);

      // Mudanças relevantes do serviço viram eventos VISÍVEIS ao cliente na
      // página pública de acompanhamento (mesma tx).
      if (dto.scheduledEnd !== undefined) {
        const newEnd = toDate(dto.scheduledEnd) ?? null;
        const oldEnd = existing.scheduled_end ?? null;
        if ((newEnd?.getTime() ?? null) !== (oldEnd?.getTime() ?? null)) {
          await this.repo.createEvent(user.tenantId, id, {
            kind: 'note',
            message: newEnd
              ? `Previsão de entrega: ${formatBrDate(newEnd)}`
              : 'Previsão de entrega removida',
            visiblePublic: true,
            createdBy: user.userId,
          });
        }
      }
      if (dto.diagnosis !== undefined) {
        const newDiag = dto.diagnosis.trim() || null;
        const oldDiag = existing.diagnosis ?? null;
        if (newDiag && newDiag !== oldDiag) {
          await this.repo.createEvent(user.tenantId, id, {
            kind: 'note',
            message: 'Diagnóstico atualizado',
            visiblePublic: true,
            createdBy: user.userId,
          });
        }
      }

      // Desconto do cabeçalho mudou → recalcula total.
      if (dto.discount !== undefined) await this.recomputeTotal(id);
      return this.repo.findOrderById(id);
    });
    await this.audit.log(user.tenantId, user.userId, 'os_update', id);
    this.emitOsChanged(user.tenantId, id, 'fields');
    return order;
  }

  /**
   * Declara a OS como FIADO — o operador levou o título ao caixa e recebeu zero.
   *
   * Existe porque "passou pelo caixa" é o que separa dívida de trabalho em
   * andamento (ver `passouPeloCaixa` no módulo de fiado), e receber zero é o
   * único caminho que não deixa lançamento nenhum para provar a passagem.
   *
   * Idempotente: declarar duas vezes não reescreve a data nem duplica auditoria
   * — offline a mesma mutação pode chegar repetida.
   */
  async markFiado(user: AuthUser, id: string) {
    const { order, jaEra } = await this.tenant.withTenantTx(async () => {
      const existing = await this.repo.findOrderById(id);
      if (!existing || existing.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      if (existing.status === 'cancelada') {
        throw new BadRequestException('OS cancelada não pode virar fiado.');
      }
      if (existing.fiado_at) return { order: existing, jaEra: true };
      return {
        order: await this.repo.setFiadoAt(id, new Date()),
        jaEra: false,
      };
    });
    if (jaEra) return order;
    await this.audit.log(user.tenantId, user.userId, 'os_fiado', id);
    this.emitOsChanged(user.tenantId, id, 'fields');
    return order;
  }

  /**
   * Exclui uma OS (soft delete — a linha continua no banco com `deleted_at`).
   *
   * Uma OS não é um rascunho: ela consome peça do estoque, gera recebimento no
   * caixa e pode ter nota fiscal. Sumir com ela sem olhar para isso deixa
   * rastro que ninguém consegue explicar depois — peça faltando na prateleira,
   * dinheiro no extrato apontando para uma OS que não abre, cobrança viva em "a
   * receber". Então:
   *
   * - exige `os.approve` (mesmo público que aprova e reabre — nunca o mecânico
   *   com `os.write`), porque é destrutivo e mexe em faturamento apurado;
   * - RECUSA enquanto houver documento de outro módulo amarrado (nota fiscal
   *   ativa), pagamento lançado no caixa ou parcela de fiado em aberto — nos
   *   dois últimos casos o caminho é estornar/quitar primeiro, no Caixa, onde a
   *   baixa fica registrada em vez de desaparecer;
   * - DEVOLVE ao estoque tudo que a OS tinha consumido, porque a peça que ela
   *   baixou não foi usada em serviço nenhum se a OS não existe mais.
   */
  async deleteOrder(user: AuthUser, id: string) {
    if (!(await this.userHasPermission(user, 'os.approve'))) {
      throw new ForbiddenException('Sem permissão para excluir OS.');
    }
    // Carrega a OS inteira ANTES de excluir: depois do soft delete ela some das
    // consultas, e os itens são justamente o que precisa voltar ao estoque.
    const order = await this.getOrderOrThrow(id);

    const impedimento = await this.orderLocks.primeiroImpedimento(id);
    if (impedimento) throw new BadRequestException(impedimento);

    // Dinheiro: quem sabe é o caixa, e a OS pergunta por id ("aponta, não
    // invade"). `paid` cobre recebimento E desconto concedido — os dois são
    // baixa da dívida e os dois viraram lançamento no livro caixa.
    const pagamento = await this.cashier.getPaymentSummary(
      user.tenantId,
      id,
      toNum(order.total),
    );
    if (pagamento.paid > 0) {
      throw new BadRequestException(
        'Esta OS já tem pagamento lançado no caixa. Estorne os lançamentos em ' +
          'Pagamentos antes de excluí-la.',
      );
    }
    const parcelas = await this.cashier.contarParcelasEmAberto(
      user.tenantId,
      'os',
      id,
    );
    if (parcelas > 0) {
      throw new BadRequestException(
        `Esta OS tem ${parcelas} parcela(s) de fiado em aberto. Quite ou ` +
          'cancele o parcelamento antes de excluí-la.',
      );
    }

    const result = await this.tenant.withTenantTx(() =>
      this.repo.softDelete(id),
    );

    // Estoque de volta à prateleira. FORA da tx (reconcile abre a própria) e
    // best-effort, como nas demais reconciliações: a OS já foi excluída, e um
    // erro de estoque num item não pode ressuscitá-la pela metade.
    const linhasDeEstoque = order.items.filter(
      (i) => i.kind === 'product' && i.inventory_item_id,
    ).length;
    if (linhasDeEstoque > 0) {
      await this.reconcileOrderStock(user, order, { devolverTudo: true });
    }
    // Só houve devolução se a OS tinha de fato baixado a peça: numa OS que
    // morreu antes de entrar em execução a reconciliação é um no-op, e dizer
    // "devolvi 3 itens" na auditoria seria mentira.
    const devolvidos = consumes(order.status) ? linhasDeEstoque : 0;

    await this.audit.log(user.tenantId, user.userId, 'os_delete', id, {
      status: order.status,
      total: toNum(order.total),
      itensDevolvidos: devolvidos,
    });
    this.emitOsChanged(user.tenantId, id, 'status');
    return result;
  }

  // ===================== Timeline / notas =====================
  /**
   * Adiciona uma nota manual à timeline da OS. `visiblePublic` (default false)
   * controla se a nota aparece na página pública de acompanhamento.
   */
  async createNote(user: AuthUser, orderId: string, dto: CreateNoteDto) {
    const event = await this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(orderId);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      this.assertEditable(order);
      return this.repo.createEvent(user.tenantId, orderId, {
        kind: 'note',
        message: dto.message.trim(),
        visiblePublic: dto.visiblePublic ?? false,
        createdBy: user.userId,
      });
    });
    // Push em tempo real: itens/observação mudam o que a tela mostra.
    this.emitOsChanged(user.tenantId, orderId, 'note');
    return event;
  }

  // ===================== Fotos =====================
  /**
   * Anexa uma foto à OS. Valida ordem + tipo/tamanho do arquivo, sobe o binário ao
   * storage **FORA de qualquer transação de banco** (regra de ouro), e só então
   * persiste a linha + um evento 'photo' na timeline (na mesma tx). Retorna a foto
   * com a URL pública.
   */
  async addPhoto(
    user: AuthUser,
    orderId: string,
    file: UploadedImage | undefined,
    caption?: string,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Arquivo de imagem é obrigatório.');
    }
    if (!file.mimetype?.startsWith('image/')) {
      throw new BadRequestException('O arquivo deve ser uma imagem.');
    }
    if (file.size > OsService.MAX_PHOTO_BYTES) {
      throw new BadRequestException('Imagem muito grande (máx. 8 MB).');
    }

    // Confere que a OS existe / não está deletada / é editável ANTES do upload.
    const order = await this.getOrderOrThrow(orderId);
    this.assertEditable(order);

    // Chave única + extensão a partir do mimetype (genérica).
    const ext = (file.mimetype.split('/')[1] || 'bin').replace(
      /[^a-z0-9]/gi,
      '',
    );
    const key = `os/${orderId}/${randomUUID()}.${ext}`;

    // Upload do binário — FORA de transação de banco.
    await this.storage.put(key, file.buffer, file.mimetype);
    const url = this.storage.url(key);

    const photo = await this.tenant.withTenantTx(async () => {
      const created = await this.repo.addPhoto(user.tenantId, {
        order_id: orderId,
        storage_key: key,
        url,
        caption: caption?.trim() || null,
        uploaded_by: user.userId,
      });
      // Evento 'photo' na timeline (visível ao cliente) — mesma tx.
      //
      // A LEGENDA vira o texto do evento quando existe: é ela que diz o que
      // foi feito ("Troquei a correia dentada"). Sem isso o cliente lia
      // "Foto adicionada" e tinha de deduzir o serviço pela imagem — e o
      // mecânico precisaria de duas ações (subir a foto e escrever uma nota)
      // para registrar UM acontecimento.
      await this.repo.createEvent(user.tenantId, orderId, {
        kind: 'photo',
        message: caption?.trim() || 'Foto adicionada',
        photoId: created.id,
        visiblePublic: true,
        createdBy: user.userId,
      });
      return created;
    });
    this.emitOsChanged(user.tenantId, orderId, 'photos');
    await this.audit.log(user.tenantId, user.userId, 'os_photo_add', orderId, {
      photoId: photo.id,
    });
    return photo;
  }

  /**
   * Remove uma foto da OS: busca a linha, apaga o binário no storage **fora da tx**,
   * depois deleta a linha (hard delete — não é registro histórico; o evento de
   * timeline permanece).
   */
  async deletePhoto(user: AuthUser, orderId: string, photoId: string) {
    const photo = await this.tenant.withTenantTx(async () => {
      const found = await this.repo.findPhotoById(photoId);
      if (!found || found.order_id !== orderId) {
        throw new NotFoundException('Foto não encontrada.');
      }
      return found;
    });

    // Remoção no storage — FORA de transação de banco. Best-effort: falha no
    // storage não impede a deleção da linha (loga um aviso).
    try {
      await this.storage.remove(photo.storage_key);
    } catch (e) {
      this.logger.warn(
        `Remoção do arquivo falhou (foto ${photoId}): ${(e as Error).message}`,
      );
    }

    await this.tenant.withTenantTx(() => this.repo.deletePhoto(photoId));
    this.emitOsChanged(user.tenantId, orderId, 'photos');
    await this.audit.log(
      user.tenantId,
      user.userId,
      'os_photo_delete',
      orderId,
      {
        photoId,
      },
    );
    return { id: photoId, deleted: true };
  }

  // ---- Comentários das fotos (thread staff + cliente) ----

  /** Garante que a foto existe E pertence à OS (tenant-scoped). */
  private async assertPhotoInOrder(orderId: string, photoId: string) {
    const found = await this.repo.findPhotoById(photoId);
    if (!found || found.order_id !== orderId) {
      throw new NotFoundException('Foto não encontrada.');
    }
  }

  async listPhotoComments(user: AuthUser, orderId: string, photoId: string) {
    return this.tenant.withTenantTx(async () => {
      await this.assertPhotoInOrder(orderId, photoId);
      const comments = await this.repo.listPhotoComments(photoId);
      return comments.map((c) => ({
        authorKind: c.author_kind,
        authorName: c.author_name,
        body: c.body,
        createdAt: c.created_at,
      }));
    });
  }

  async addPhotoComment(
    user: AuthUser,
    orderId: string,
    photoId: string,
    body: string,
  ) {
    const text = body?.trim();
    if (!text)
      throw new BadRequestException('O comentário não pode ser vazio.');
    const created = await this.tenant.withTenantTx(async () => {
      await this.assertPhotoInOrder(orderId, photoId);
      return this.repo.addPhotoComment(user.tenantId, {
        photoId,
        authorKind: 'staff',
        authorUserId: user.userId,
        authorName: 'Equipe',
        body: text,
      });
    });
    return {
      authorKind: created.author_kind,
      authorName: created.author_name,
      body: created.body,
      createdAt: created.created_at,
    };
  }

  /**
   * Bloqueia edição de conteúdo quando a OS está num estado terminal
   * (`cancelada`/`entregue`). Os dois voltam a ser editáveis pela reabertura
   * (ver [isReopen]) — daí a mensagem dizer o que fazer, e não só "não pode".
   */
  private assertEditable(order: { status: string }) {
    if (!TERMINAL_STATUSES.has(order.status as OsStatus)) return;
    if (order.status === 'cancelada') {
      throw new BadRequestException(
        'OS cancelada não pode ser alterada. Reabra a OS para editá-la.',
      );
    }
    if (order.status === 'sem_conserto') {
      throw new BadRequestException(
        'OS sem conserto não pode ser alterada. Entregue ou cancele.',
      );
    }
    throw new BadRequestException(
      'OS entregue não pode ser alterada. Reabra a OS para editá-la.',
    );
  }

  // ===================== Workflow =====================
  async changeStatus(user: AuthUser, id: string, dto: ChangeStatusDto) {
    const to = dto.status;
    const order = await this.getOrderOrThrow(id);
    const from = order.status as OsStatus;

    if (from === to)
      throw new BadRequestException('A OS já está neste status.');
    if (!TRANSITIONS[from]?.includes(to)) {
      throw new BadRequestException(`Transição inválida: ${from} → ${to}.`);
    }
    // Aprovar exige a permissão os.approve (owner/gerente têm; mecânico não).
    if (
      to === 'aprovada' &&
      !(await this.userHasPermission(user, 'os.approve'))
    ) {
      throw new ForbiddenException('Sem permissão para aprovar OS.');
    }
    // Reabrir é privilegiado — mesmo público de aprovar.
    const reabrindo = isReopen(from, to);
    if (reabrindo && !(await this.userHasPermission(user, 'os.approve'))) {
      throw new ForbiddenException('Sem permissão para reabrir OS.');
    }
    // Reabrir uma OS FINALIZADA destrava a edição de valores já fechados: se
    // outro módulo tem documento amarrado a ela (nota fiscal ativa), não passa.
    // OS cancelada nunca faturou nada — não precisa da consulta.
    if (reabrindo && from !== 'cancelada') {
      const impedimento = await this.orderLocks.primeiroImpedimento(id);
      if (impedimento) throw new BadRequestException(impedimento);
    }

    const fields: {
      status: string;
      started_at?: Date;
      finished_at?: Date;
      // Aceita null: reabrir uma OS entregue APAGA o carimbo de entrega.
      closed_at?: Date | null;
    } = { status: to };
    // Carimbos de ciclo são gravados UMA vez, na primeira passagem. Reabrir e
    // refinalizar uma OS é CORREÇÃO, não um serviço novo: a data em que o
    // trabalho aconteceu não muda. Sobrescrevê-la mudaria de mês o faturamento
    // já apurado, porque os relatórios agrupam por
    // COALESCE(finished_at, closed_at) — a correção de uma OS de janeiro
    // reapareceria como receita do mês em que alguém a corrigiu.
    if (to === 'em_execucao' && !order.started_at) {
      fields.started_at = new Date();
    }
    if (to === 'concluida' && !order.finished_at) {
      fields.finished_at = new Date();
    }
    if (to === 'entregue') fields.closed_at = new Date();
    // Reaberta, a OS deixou de estar entregue — o carimbo de entrega sai e só
    // volta quando ela for entregue de novo.
    if (from === 'entregue') fields.closed_at = null;

    // Resolve o texto ANTES de abrir a transação: dentro dela só entra escrita.
    const label = reabrindo
      ? 'OS reaberta'
      : await this.statusLabel(user.tenantId, to);

    await this.tenant.withTenantTx(async () => {
      await this.repo.setStatusFields(id, fields);
      // Evento de mudança de status — mesma tx (visível na página pública).
      await this.repo.createEvent(user.tenantId, id, {
        kind: 'status_change',
        statusSnapshot: to,
        message: label,
        visiblePublic: true,
        createdBy: user.userId,
      });
    });
    await this.audit.log(user.tenantId, user.userId, 'os_status_change', id, {
      from,
      to,
    });
    this.emitOsChanged(user.tenantId, id, 'status');

    // Baixa/estorno de estoque conforme o novo status (idempotente). Substitui o
    // antigo applyStock/stock_applied. FORA de withTenantTx (reconcile abre a
    // própria tx). best-effort: erro de estoque não desfaz a transição.
    const after = await this.getOrderOrThrow(id);
    await this.reconcileOrderStock(user, after);

    if (to === 'cancelada') {
      const devolvidos = after.items.filter(
        (i) => i.kind === 'product' && i.inventory_item_id,
      ).length;
      if (devolvidos > 0) {
        await this.audit.log(
          user.tenantId,
          user.userId,
          'os_stock_reconcile',
          id,
          { event: 'cancel_reversal', items: devolvidos },
        );
        // Nota interna na timeline (best-effort — não bloqueia).
        try {
          await this.tenant.withTenantTx(() =>
            this.repo.createEvent(user.tenantId, id, {
              kind: 'note',
              message: `Estoque estornado: ${devolvidos} item(ns) devolvido(s).`,
              visiblePublic: false,
              createdBy: user.userId,
            }),
          );
        } catch (e) {
          this.logger.warn(
            `Nota de estorno falhou (OS ${id}): ${(e as Error).message}`,
          );
        }
      }
    }

    return this.getOrderOrThrow(id);
  }

  /**
   * Reconcilia o estoque de TODAS as linhas-produto da OS para o alvo conforme o
   * status atual (consome → quantidade; senão → 0). Idempotente (delegado ao
   * inventory). Best-effort: erro num item (ex.: estoque insuficiente) NÃO
   * bloqueia a operação — apenas loga. Roda FORA de transação de banco
   * (reconcileConsumption abre a própria via runWithTenant).
   */
  private async reconcileOrderStock(
    user: AuthUser,
    order: {
      id: string;
      status: string;
      items: Array<{
        id: string;
        kind: string;
        inventory_item_id: string | null;
        quantity: Prisma.Decimal | number;
      }>;
    },
    opts: { devolverTudo?: boolean } = {},
  ): Promise<void> {
    // `devolverTudo` zera o consumo independentemente do status — é o caso da
    // OS excluída, que some do negócio mas cujo status ainda diz "entregue".
    const target = !opts.devolverTudo && consumes(order.status);
    for (const item of order.items) {
      if (item.kind !== 'product' || !item.inventory_item_id) continue;
      try {
        await this.inventory.reconcileConsumption(user.tenantId, {
          inventoryItemId: item.inventory_item_id,
          refType: 'service_order',
          refId: order.id,
          refItemId: item.id,
          targetQty: target ? toNum(item.quantity) : 0,
          createdBy: user.userId,
        });
      } catch (e) {
        this.logger.warn(
          `Reconciliação de estoque falhou (OS ${order.id}, item ${item.id}): ${
            (e as Error).message
          }`,
        );
      }
    }
  }

  // ===================== Items =====================
  async addItem(user: AuthUser, orderId: string, dto: CreateItemDto) {
    let name = dto.name?.trim() || '';
    let unitPrice = dto.unitPrice ?? 0;
    let kind: 'product' | 'service' = dto.kind;
    let inventoryItemId: string | null = null;

    if (dto.inventoryItemId) {
      // Snapshot a partir do item de estoque (service público — não toca a tabela alheia).
      const invItem = await this.inventory.getItem(dto.inventoryItemId);
      inventoryItemId = invItem.id;
      name = invItem.name;
      kind = (invItem.kind as 'product' | 'service') ?? dto.kind;
      if (dto.unitPrice === undefined) unitPrice = toNum(invItem.sale_price);
    } else if (!name) {
      throw new BadRequestException('Nome é obrigatório para item avulso.');
    }

    const quantity = dto.quantity ?? 1;
    const discount = dto.discount ?? 0;
    const total = Math.max(0, quantity * unitPrice - discount);

    const result = await this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(orderId);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      this.assertEditable(order);
      const item = await (async () => {
        try {
          return await this.repo.addItem(user.tenantId, {
            id: dto.id,
            order_id: orderId,
            kind,
            inventory_item_id: inventoryItemId,
            name,
            quantity,
            unit_price: unitPrice,
            discount,
            total,
          });
        } catch (e) {
          // `service_order_item` não tem unique além da PK: P2002 com id do
          // cliente presente SÓ pode ser o id duplicado (replay repetido).
          if (dto.id && isUniqueViolation(e)) {
            throw new ConflictException('Registro já existe (id duplicado).');
          }
          throw e;
        }
      })();
      await this.recomputeTotal(orderId);
      // Rastro na timeline — mesma tx. O cliente acompanha o que está sendo
      // feito no carro dele, item a item, em vez de ver só o status pular de
      // "em execução" para "concluída".
      //
      // SEM VALOR de propósito: a página pública não expõe preços (ver
      // `os-public.service.ts`), e um evento com preço furaria isso por trás.
      await this.repo.createEvent(user.tenantId, orderId, {
        kind: 'note',
        message: `${kind === 'service' ? 'Serviço' : 'Peça'} adicionada: ${name}`,
        visiblePublic: true,
        createdBy: user.userId,
      });
      return item;
    });
    // Se a OS já consome estoque, baixa a linha recém-criada (fora da tx).
    const orderAfterAdd = await this.getOrderOrThrow(orderId);
    if (consumes(orderAfterAdd.status)) {
      const created = orderAfterAdd.items.find((i) => i.id === result.id);
      if (created)
        await this.reconcileOrderStock(user, {
          ...orderAfterAdd,
          items: [created],
        });
    }
    // Push em tempo real: itens/observação mudam o que a tela mostra.
    this.emitOsChanged(user.tenantId, orderId, 'items');
    return result;
  }

  async updateItem(
    user: AuthUser,
    orderId: string,
    itemId: string,
    dto: UpdateItemDto,
  ) {
    const item = await this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(orderId);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      this.assertEditable(order);
      const existing = await this.repo.findItemById(itemId);
      if (!existing || existing.order_id !== orderId)
        throw new NotFoundException('Item não encontrado.');

      const quantity = dto.quantity ?? toNum(existing.quantity);
      const unitPrice = dto.unitPrice ?? toNum(existing.unit_price);
      const discount = dto.discount ?? toNum(existing.discount);
      const total = Math.max(0, quantity * unitPrice - discount);

      const data: Record<string, unknown> = { total };
      if (dto.name !== undefined) data.name = dto.name.trim();
      if (dto.quantity !== undefined) data.quantity = dto.quantity;
      if (dto.unitPrice !== undefined) data.unit_price = dto.unitPrice;
      if (dto.discount !== undefined) data.discount = dto.discount;

      const updated = await this.repo.updateItem(itemId, data);
      await this.recomputeTotal(orderId);
      return updated;
    });
    // Reconcilia o estoque da linha se a OS consome (fora da tx).
    const orderAfterUpd = await this.getOrderOrThrow(orderId);
    if (consumes(orderAfterUpd.status)) {
      const changed = orderAfterUpd.items.find((i) => i.id === itemId);
      if (changed)
        await this.reconcileOrderStock(user, {
          ...orderAfterUpd,
          items: [changed],
        });
    }
    // Push em tempo real: itens/observação mudam o que a tela mostra.
    this.emitOsChanged(user.tenantId, orderId, 'items');
    return item;
  }

  async deleteItem(user: AuthUser, orderId: string, itemId: string) {
    const { removed, order } = await this.tenant.withTenantTx(async () => {
      const order = await this.repo.findOrderById(orderId);
      if (!order || order.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      this.assertEditable(order);
      const existing = await this.repo.findItemById(itemId);
      if (!existing || existing.order_id !== orderId)
        throw new NotFoundException('Item não encontrado.');
      await this.repo.deleteItem(itemId);
      await this.recomputeTotal(orderId);
      // Remoção também é rastro: o cliente que viu "Peça adicionada" precisa
      // ver que ela saiu, senão a timeline mente por omissão.
      await this.repo.createEvent(user.tenantId, orderId, {
        kind: 'note',
        message:
          `${existing.kind === 'service' ? 'Serviço' : 'Peça'} removida: ` +
          `${existing.name}`,
        visiblePublic: true,
        createdBy: user.userId,
      });
      return { removed: existing, order };
    });
    // Estorna o consumo da linha removida (alvo 0) se a OS consome (fora da tx).
    if (
      consumes(order.status) &&
      removed.kind === 'product' &&
      removed.inventory_item_id
    ) {
      try {
        await this.inventory.reconcileConsumption(user.tenantId, {
          inventoryItemId: removed.inventory_item_id,
          refType: 'service_order',
          refId: orderId,
          refItemId: itemId,
          targetQty: 0,
          createdBy: user.userId,
        });
      } catch (e) {
        this.logger.warn(
          `Estorno de estoque falhou (OS ${orderId}, item ${itemId}): ${
            (e as Error).message
          }`,
        );
      }
    }
    // Push em tempo real: itens/observação mudam o que a tela mostra.
    this.emitOsChanged(user.tenantId, orderId, 'items');
    return { id: itemId, deleted: true };
  }

  // ===================== Templates de serviço =====================
  /**
   * Resolve os itens de um template (DTO → dados do repo). Para itens com
   * `inventoryItemId`, faz snapshot de nome/preço via `inventory.getItem`
   * (service público — não toca a tabela alheia). Cada getItem abre a PRÓPRIA
   * withTenantTx, então resolvemos SEQUENCIALMENTE e FORA de qualquer tx (aninhar
   * esgota o pool). Itens avulsos exigem `name`.
   */
  private async resolveTemplateItems(
    items: TemplateItemDto[],
  ): Promise<CreateTemplateItemData[]> {
    const resolved: CreateTemplateItemData[] = [];
    for (const dto of items) {
      let name = dto.name?.trim() || '';
      let unitPrice: number | null = dto.unitPrice ?? null;
      let kind: 'product' | 'service' = dto.kind;
      let inventoryItemId: string | null = null;

      if (dto.inventoryItemId) {
        const invItem = await this.inventory.getItem(dto.inventoryItemId);
        inventoryItemId = invItem.id;
        name = invItem.name;
        kind = (invItem.kind as 'product' | 'service') ?? dto.kind;
        if (dto.unitPrice === undefined) unitPrice = toNum(invItem.sale_price);
      } else if (!name) {
        throw new BadRequestException('Nome é obrigatório para item avulso.');
      }

      resolved.push({
        kind,
        inventory_item_id: inventoryItemId,
        name,
        quantity: dto.quantity ?? 1,
        unit_price: unitPrice,
      });
    }
    return resolved;
  }

  async createTemplate(user: AuthUser, dto: CreateTemplateDto) {
    // Snapshot dos itens FORA da tx do template (getItem abre a própria tx).
    const items = await this.resolveTemplateItems(dto.items ?? []);

    const template = await this.tenant.withTenantTx(async () => {
      const created = await this.repo.createTemplate(user.tenantId, {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
      });
      for (const item of items) {
        await this.repo.addTemplateItem(user.tenantId, created.id, item);
      }
      return this.repo.findTemplateById(created.id);
    });
    await this.audit.log(
      user.tenantId,
      user.userId,
      'os_template_create',
      template!.id,
    );
    const [enriched] = await this.enrichTemplates([template!]);
    return enriched;
  }

  /**
   * Enriquece templates com o preço CORRENTE do estoque e o total somado. Itens
   * vinculados ao estoque (`inventory_item_id`) refletem o nome/preço atual via
   * `inventory.getItemsByIds` (mesma lógica do `applyTemplate`); avulsos e itens
   * cujo estoque sumiu mantêm o snapshot gravado. `total` = Σ(quantidade × preço).
   * Roda FORA de qualquer tx (getItemsByIds abre a própria — não aninhar).
   */
  private async enrichTemplates<
    T extends {
      items: Array<{
        inventory_item_id: string | null;
        name: string;
        kind: string;
        quantity: Prisma.Decimal;
        unit_price: Prisma.Decimal | null;
      }>;
    },
  >(templates: T[]): Promise<Array<T & { total: string }>> {
    const ids = [
      ...new Set(
        templates
          .flatMap((t) => t.items)
          .map((i) => i.inventory_item_id)
          .filter((id): id is string => !!id),
      ),
    ];
    const live = await this.inventory.getItemsByIds(ids);
    const byId = new Map(live.map((it) => [it.id, it]));

    return templates.map((t) => {
      const items = t.items.map((it) => {
        const inv = it.inventory_item_id
          ? byId.get(it.inventory_item_id)
          : null;
        return inv
          ? {
              ...it,
              name: inv.name,
              kind: inv.kind,
              unit_price: inv.sale_price,
            }
          : it;
      });
      const total = items.reduce(
        (acc, it) =>
          acc + Math.max(0, toNum(it.quantity) * toNum(it.unit_price)),
        0,
      );
      return { ...t, items, total: total.toFixed(2) };
    });
  }

  async listTemplates(_user: AuthUser, query: ListTemplatesQueryDto = {}) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
    const { items, total } = await this.tenant.withTenantTx(() =>
      this.repo.listTemplates({
        q: query.q?.trim() || undefined,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    );
    const enriched = await this.enrichTemplates(items);
    return { items: enriched, total, page, pageSize };
  }

  async getTemplate(_user: AuthUser, id: string) {
    const template = await this.tenant.withTenantTx(async () => {
      const found = await this.repo.findTemplateById(id);
      if (!found || found.deleted_at)
        throw new NotFoundException('Template não encontrado.');
      return found;
    });
    const [enriched] = await this.enrichTemplates([template]);
    return enriched;
  }

  async updateTemplate(user: AuthUser, id: string, dto: UpdateTemplateDto) {
    // Snapshot dos novos itens FORA da tx (getItem abre a própria tx).
    const items =
      dto.items !== undefined
        ? await this.resolveTemplateItems(dto.items)
        : undefined;

    const template = await this.tenant.withTenantTx(async () => {
      const existing = await this.repo.findTemplateById(id);
      if (!existing || existing.deleted_at)
        throw new NotFoundException('Template não encontrado.');
      const data: { name?: string; description?: string | null } = {};
      if (dto.name !== undefined) data.name = dto.name.trim();
      if (dto.description !== undefined)
        data.description = dto.description.trim() || null;
      if (Object.keys(data).length) await this.repo.updateTemplate(id, data);
      if (items !== undefined) {
        // Substituição integral dos itens.
        await this.repo.deleteTemplateItems(id);
        for (const item of items) {
          await this.repo.addTemplateItem(user.tenantId, id, item);
        }
      }
      return this.repo.findTemplateById(id);
    });
    await this.audit.log(user.tenantId, user.userId, 'os_template_update', id);
    const [enriched] = await this.enrichTemplates([template!]);
    return enriched;
  }

  async deleteTemplate(user: AuthUser, id: string) {
    const result = await this.tenant.withTenantTx(async () => {
      const existing = await this.repo.findTemplateById(id);
      if (!existing || existing.deleted_at)
        throw new NotFoundException('Template não encontrado.');
      return this.repo.softDeleteTemplate(id);
    });
    await this.audit.log(user.tenantId, user.userId, 'os_template_delete', id);
    return result;
  }

  /**
   * Aplica um template a uma OS: para cada item do template, insere um
   * `service_order_item` na OS. Itens com `inventory_item_id` re-fazem snapshot do
   * nome/preço ATUAL via `inventory.getItem` (preço corrente no momento de aplicar);
   * avulsos usam o nome/preço gravado no template. Recalcula o total e adiciona um
   * evento de nota na timeline (interno). Retorna a OS atualizada (com itens/eventos).
   */
  async applyTemplate(user: AuthUser, orderId: string, templateId: string) {
    // Carrega OS + template (cada um na própria tx) e re-snapshot dos itens de
    // estoque ANTES da tx de escrita (getItem abre a própria tx — não aninhar).
    const template = await this.getTemplate(user, templateId);
    // Garante OS existente / não deletada / editável antes do re-snapshot.
    const target = await this.getOrderOrThrow(orderId);
    this.assertEditable(target);

    // Resolve os itens a inserir (re-snapshot do preço atual quando vinculado ao estoque).
    const toInsert: Array<{
      kind: 'product' | 'service';
      inventory_item_id: string | null;
      name: string;
      quantity: number;
      unit_price: number;
    }> = [];
    for (const ti of template.items) {
      let name = ti.name;
      let unitPrice = toNum(ti.unit_price);
      let kind = ti.kind as 'product' | 'service';
      let inventoryItemId: string | null = ti.inventory_item_id;
      if (ti.inventory_item_id) {
        // Re-snapshot do preço/nome CORRENTE no momento de aplicar.
        const invItem = await this.inventory.getItem(ti.inventory_item_id);
        inventoryItemId = invItem.id;
        name = invItem.name;
        kind = (invItem.kind as 'product' | 'service') ?? kind;
        unitPrice = toNum(invItem.sale_price);
      }
      toInsert.push({
        kind,
        inventory_item_id: inventoryItemId,
        name,
        quantity: toNum(ti.quantity),
        unit_price: unitPrice,
      });
    }

    const updated = await this.tenant.withTenantTx(async () => {
      const existing = await this.repo.findOrderById(orderId);
      if (!existing || existing.deleted_at)
        throw new NotFoundException('OS não encontrada.');
      for (const it of toInsert) {
        const total = Math.max(0, it.quantity * it.unit_price);
        await this.repo.addItem(user.tenantId, {
          order_id: orderId,
          kind: it.kind,
          inventory_item_id: it.inventory_item_id,
          name: it.name,
          quantity: it.quantity,
          unit_price: it.unit_price,
          discount: 0,
          total,
        });
      }
      await this.recomputeTotal(orderId);
      await this.repo.createEvent(user.tenantId, orderId, {
        kind: 'note',
        message: `Template aplicado: ${template.name}`,
        visiblePublic: false,
        createdBy: user.userId,
      });
      return this.repo.findOrderById(orderId);
    });
    await this.audit.log(
      user.tenantId,
      user.userId,
      'os_template_apply',
      orderId,
      { templateId },
    );
    return updated;
  }

  // ===================== Agenda / Agendamento de itens =====================

  /**
   * Retorna as OSes com scheduled_start no período, no formato AgendaItem
   * (mesmo contrato do endpoint GET /schedule/agenda). Chamado pelo ScheduleModule.
   */
  async getAgendaItems(
    user: AuthUser,
    opts: { from: Date; to: Date; assignedTo?: string },
  ) {
    const orders = await this.tenant.withTenantTx(() =>
      this.repo.getScheduledOrders({
        from: opts.from,
        to: opts.to,
        assignedTo: opts.assignedTo,
      }),
    );

    // Resolve member names (userId → fullName) for any assigned_to present.
    // assigned_to guarda o userId (não o membershipId) — ver os_repository_impl.dart.
    const memberIds = [
      ...new Set(orders.map((o) => o.assigned_to).filter(Boolean)),
    ] as string[];
    let memberNameMap = new Map<string, string>();
    if (memberIds.length > 0) {
      const members = await this.iam.listMembers();
      memberNameMap = new Map(
        members
          .filter((m) => m.userId && m.fullName)
          .map((m) => [m.userId, m.fullName as string]),
      );
    }

    return orders.map((o) => {
      const start = o.scheduled_start;
      const end = o.scheduled_end;
      const estimated_duration =
        start && end
          ? Math.round((end.getTime() - start.getTime()) / 60_000)
          : null;
      return {
        id: o.id,
        order_id: o.id,
        name: o.complaint ?? '',
        assigned_to: o.assigned_to,
        assigned_to_name: o.assigned_to
          ? (memberNameMap.get(o.assigned_to) ?? null)
          : null,
        scheduled_start: start?.toISOString() ?? null,
        scheduled_end: end?.toISOString() ?? null,
        estimated_duration,
        order: {
          id: o.id,
          number: o.number,
          status: o.status,
          customer_name: o.customer_name,
          subject_label: o.subject_label,
        },
      };
    });
  }

  /**
   * Agenda/atribui um item de OS: define técnico, horário de início e duração
   * estimada. Calcula `scheduled_end = start + duration` e verifica conflito de
   * agenda para o técnico antes de persistir. Chamado pelo ScheduleModule.
   */
  async scheduleItem(
    user: AuthUser,
    orderId: string,
    itemId: string,
    opts: {
      assignedTo?: string | null;
      scheduledStart?: string | null;
      estimatedDuration?: number | null;
    },
  ) {
    return this.tenant.withTenantTx(async () => {
      const item = await this.repo.findItemById(itemId);
      if (!item || item.order_id !== orderId)
        throw new NotFoundException('Item não encontrado.');

      const start = opts.scheduledStart ? new Date(opts.scheduledStart) : null;
      const duration = opts.estimatedDuration ?? null;
      const end =
        start && duration
          ? new Date(start.getTime() + duration * 60_000)
          : null;
      const assignedTo =
        opts.assignedTo !== undefined ? opts.assignedTo : item.assigned_to;

      // Checagem de conflito: só quando há técnico + janela de tempo definidos.
      if (assignedTo && start && end) {
        const conflicts = await this.repo.findConflicts(
          assignedTo,
          start,
          end,
          itemId,
        );
        if (conflicts.length > 0) {
          throw new BadRequestException(
            `Conflito de agenda: técnico já tem ${conflicts.length} item(ns) no mesmo horário.`,
          );
        }
      }

      return this.repo.updateItemSchedule(itemId, {
        assigned_to: opts.assignedTo,
        scheduled_start: start,
        estimated_duration: duration,
        scheduled_end: end,
      });
    });
  }

  /** Remove atribuição e agendamento de um item. Chamado pelo ScheduleModule. */
  async unscheduleItem(user: AuthUser, orderId: string, itemId: string) {
    return this.tenant.withTenantTx(async () => {
      const item = await this.repo.findItemById(itemId);
      if (!item || item.order_id !== orderId)
        throw new NotFoundException('Item não encontrado.');
      return this.repo.updateItemSchedule(itemId, {
        assigned_to: null,
        scheduled_start: null,
        estimated_duration: null,
        scheduled_end: null,
      });
    });
  }

  // ===================== Sync pull (offline) =====================

  private static readonly SYNC_ENTITIES = new Set<OsSyncEntity>([
    'service_order',
    'service_order_item',
    'service_order_event',
    'service_order_photo',
    'service_order_template',
  ]);

  /**
   * Página de mudanças de uma entidade do módulo os para o pull de sync
   * offline ("aponta, não invade": o módulo `sync` só chama este service
   * público). Mesma shape JSON dos endpoints de leitura: fotos ganham
   * `comment_count` (como `listPhotos`); templates ganham `items` aninhados
   * (como `findTemplateById`) — `service_order_template_item` não tem
   * `updated_at` próprio, então seus itens viajam dentro da linha do template;
   * OS ganham `payment_status` derivado do caixa em batch (como `listOrders`).
   */
  async listChangedSince(
    entity: string,
    cursor: { ts: string; id: string } | null,
    limit: number,
  ): Promise<ChangedSincePage> {
    if (!OsService.SYNC_ENTITIES.has(entity as OsSyncEntity)) {
      throw new BadRequestException(
        `Entidade não pertence ao módulo os: ${entity}`,
      );
    }
    const table = entity as OsSyncEntity;
    const clamped = clampChangedSinceLimit(limit);
    const tenantId = this.tenant.getTenantId();
    const page = await this.tenant.withTenantTx(async () => {
      const page = await this.repo.listChangedSince(table, cursor, clamped);
      if (table === 'service_order_photo' && page.rows.length) {
        const ids = page.rows.map((r) => (r as { id: string }).id);
        const counts = await this.repo.commentCountsByIds(ids);
        return {
          ...page,
          rows: page.rows.map((r) => {
            const row = r as { id: string };
            return { ...row, comment_count: counts.get(row.id) ?? 0 };
          }),
        };
      }
      if (table === 'service_order_template' && page.rows.length) {
        // Batch (1 query pra página toda) — nunca 1 query por template (N+1).
        const ids = page.rows.map((r) => (r as { id: string }).id);
        const allItems = await this.repo.listTemplateItemsByTemplateIds(ids);
        const byTemplate = new Map<string, typeof allItems>();
        for (const item of allItems) {
          const bucket = byTemplate.get(item.template_id) ?? [];
          bucket.push(item);
          byTemplate.set(item.template_id, bucket);
        }
        return {
          ...page,
          rows: page.rows.map((r) => {
            const row = r as { id: string };
            return { ...row, items: byTemplate.get(row.id) ?? [] };
          }),
        };
      }
      return page;
    });
    // Tag de pagamento nas OS: DERIVADA do caixa, como em `listOrders` — mesma
    // shape que o front já parseia (`payment_status`; ausente ⇒ 'a_receber').
    // FORA do withTenantTx: o caixa abre a própria via (runWithTenant) e
    // aninhar transações esgota o pool.
    if (table === 'service_order' && page.rows.length && tenantId) {
      const summaries = await this.cashier.getPaymentSummaryBatch(
        tenantId,
        page.rows.map((r) => {
          const row = r as {
            id: string;
            total: Prisma.Decimal | number | null;
          };
          return { id: row.id, total: toNum(row.total) };
        }),
      );
      return {
        ...page,
        rows: page.rows.map((r) => {
          const row = r as { id: string };
          return {
            ...row,
            payment_status: (summaries.get(row.id)?.status ??
              'a_receber') as string,
          };
        }),
      };
    }
    return page;
  }

  // ===================== Internos =====================
  /** Recalcula e persiste total = Σ(itens.total) − desconto do cabeçalho (≥0). Dentro de tx. */
  private async recomputeTotal(orderId: string) {
    const order = await this.repo.findOrderById(orderId);
    if (!order) return;
    const itemsTotal = order.items.reduce(
      (acc, it) => acc + toNum(it.total),
      0,
    );
    const total = Math.max(0, itemsTotal - toNum(order.discount));
    await this.repo.setTotal(orderId, total);
  }

  /**
   * Resolve se o cargo do usuário tem uma permissão (role/role_permission/permission
   * são tabelas globais sem RLS — mesma consulta do PermissionsGuard).
   */
  private async userHasPermission(
    user: AuthUser,
    perm: string,
  ): Promise<boolean> {
    const db = this.tenant.getClient();
    const rows = await db.$queryRaw<Array<{ key: string }>>`
      SELECT p.key FROM role r
      JOIN role_permission rp ON rp.role_id = r.id
      JOIN permission p ON p.id = rp.permission_id
      WHERE r.key = ${user.role} AND p.key = ${perm}
      LIMIT 1
    `;
    return rows.length > 0;
  }
}
