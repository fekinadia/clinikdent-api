import { Injectable, NotFoundException, ForbiddenException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogService } from '../audit/audit-log.service';
import { CreatePatientDto, UpdatePatientDto, ListPatientsQueryDto } from './dto/patient.dto';
import { PLAN_LIMITS, isValidPlan } from '../billing/plan-limits';
import { parseBirthDateSearch } from './birth-date-search';
import { PATIENT_VISIBLE } from './patient-visible';

export interface ActorContext {
  userId: number;
  ipAddress?: string | null;
}

@Injectable()
export class PatientsService {
  constructor(
    private prisma: PrismaService,
    private auditLog: AuditLogService,
  ) {}

  async create(cabinetId: number, userId: number, dto: CreatePatientDto) {
    await this.assertSousLaLimite(cabinetId);

    const numeroDossierSaisi = dto.numeroDossier?.trim();

    // Numéro de dossier saisi manuellement par le médecin : pas de retry,
    // une collision est une vraie erreur à signaler telle quelle.
    if (numeroDossierSaisi) {
      try {
        return await this.prisma.patient.create({
          data: {
            ...dto,
            dateNaissance: dto.dateNaissance ? new Date(dto.dateNaissance) : null,
            numeroDossier: numeroDossierSaisi,
            cabinetId,
            createdById: userId,
          },
        });
      } catch (e: any) {
        if (e.code === 'P2002') {
          throw new ConflictException(this.messageConflitUnicite(e));
        }
        throw e;
      }
    }

    // Numéro généré automatiquement : on retente avec le numéro suivant en
    // cas de collision, au lieu d'échouer. Une collision peut arriver si un
    // dossier a été saisi manuellement hors séquence (ex: "DOSSIER-TEST"),
    // ce qui aurait auparavant faussé le calcul du "dernier" numéro.
    const MAX_TENTATIVES = 5;
    let numeroDossier = await this.prochainNumeroDossier(cabinetId);

    for (let tentative = 0; tentative < MAX_TENTATIVES; tentative++) {
      try {
        return await this.prisma.patient.create({
          data: {
            ...dto,
            dateNaissance: dto.dateNaissance ? new Date(dto.dateNaissance) : null,
            numeroDossier,
            cabinetId,
            createdById: userId,
          },
        });
      } catch (e: any) {
        if (e.code !== 'P2002') {
          throw e;
        }
        if (!this.estConflitNumeroDossier(e)) {
          throw new ConflictException(this.messageConflitUnicite(e));
        }
        // Le numéro généré était déjà pris : on essaie le suivant.
        const n = parseInt(numeroDossier, 10);
        numeroDossier = String((isNaN(n) ? 0 : n) + 1).padStart(5, '0');
      }
    }

    throw new ConflictException(
      "Impossible de générer un numéro de dossier disponible, réessayez ou saisissez-en un manuellement.",
    );
  }

  /**
   * Calcule le prochain numéro de dossier à partir du plus grand numéro
   * purement numérique déjà utilisé dans le cabinet (et non simplement du
   * dernier patient créé, qui peut avoir un numéro saisi manuellement hors
   * séquence, ex: "DOSSIER-TEST", ce qui faussait le calcul).
   */
  private async prochainNumeroDossier(cabinetId: number): Promise<string> {
    const patients = await this.prisma.patient.findMany({
      where: { cabinetId },
      select: { numeroDossier: true },
    });

    const max = patients.reduce((acc, p) => {
      if (/^\d+$/.test(p.numeroDossier)) {
        const n = parseInt(p.numeroDossier, 10);
        if (n > acc) return n;
      }
      return acc;
    }, 0);

    return String(max + 1).padStart(5, '0');
  }

  private estConflitNumeroDossier(e: any): boolean {
    const target: string[] = Array.isArray(e?.meta?.target)
      ? e.meta.target
      : typeof e?.meta?.target === 'string'
        ? [e.meta.target]
        : [];
    return target.some((t) => t.includes('numero_dossier'));
  }

  /**
   * Traduit une erreur Prisma P2002 (violation de contrainte unique) en un
   * message compréhensible, selon la colonne réellement en conflit
   * (`e.meta.target`), au lieu de supposer systématiquement qu'il s'agit du
   * numéro de dossier.
   */
  private messageConflitUnicite(e: any): string {
    const target: string[] = Array.isArray(e?.meta?.target)
      ? e.meta.target
      : typeof e?.meta?.target === 'string'
        ? [e.meta.target]
        : [];

    if (target.some((t) => t.includes('numero_dossier'))) {
      return 'Ce numéro de dossier est déjà utilisé';
    }
    if (target.some((t) => t.includes('gsm'))) {
      return 'Ce numéro de téléphone est déjà utilisé';
    }
    if (target.some((t) => t.includes('email'))) {
      return 'Cette adresse email est déjà utilisée';
    }
    return 'Cette information existe déjà pour un autre patient';
  }

  async findAll(cabinetId: number, query: ListPatientsQueryDto) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const skip = (page - 1) * limit;

    const where: any = { cabinetId };

    if (query.search) {
      // Recherche "prénom nom" (2026-09-30) : avant, "karim benali" ne
      // trouvait rien car on cherchait la chaîne ENTIÈRE dans nom OU dans
      // prenom séparément — or "karim benali" n'apparaît ni dans nom
      // ("Benali") ni dans prenom ("Karim") pris isolément. On découpe
      // maintenant la recherche en mots et on exige que CHAQUE mot se
      // retrouve dans nom OU prenom (peu importe l'ordre des mots), ce qui
      // couvre "karim benali" comme "benali karim".
      const words = query.search.trim().split(/\s+/).filter(Boolean);
      const nameMatch = {
        AND: words.map((w) => ({
          OR: [
            { nom: { contains: w, mode: 'insensitive' } },
            { prenom: { contains: w, mode: 'insensitive' } },
          ],
        })),
      };
      where.OR = [
        nameMatch,
        { gsm: { contains: query.search } },
        { numeroDossier: { contains: query.search } },
      ];

      // Recherche par date de naissance (2026-10-19) : "13/01/1990",
      // "13 jan", "01/1990", "1990"… (voir birth-date-search.ts). Si la
      // saisie n'est pas une date, rien ne change.
      const naissance = parseBirthDateSearch(query.search);
      if (naissance?.kind === 'exact') {
        where.OR.push({ dateNaissance: naissance.date });
      } else if (naissance?.kind === 'range') {
        where.OR.push({ dateNaissance: { gte: naissance.from, lt: naissance.to } });
      } else if (naissance?.kind === 'dayMonth') {
        // Jour + mois sans année (anniversaires) : Prisma ne sait pas
        // filtrer sur une partie de date, on récupère donc les identifiants
        // en SQL (requête paramétrée, limitée au cabinet).
        const lignes = await this.prisma.$queryRaw<{ id: number }[]>`
          SELECT id FROM patients
          WHERE cabinet_id = ${cabinetId}
            AND date_naissance IS NOT NULL
            AND EXTRACT(MONTH FROM date_naissance)::int = ${naissance.month}::int
            AND EXTRACT(DAY FROM date_naissance)::int = ${naissance.day}::int`;
        where.OR.push({ id: { in: lignes.map((l) => l.id) } });
      }
    }

    if (query.estProspect === 'false') {
      where.AND = [PATIENT_VISIBLE];
    } else if (query.estProspect === 'true') {
      where.estProspect = true;
    }

    const sortOrder = query.sortOrder === 'desc' ? 'desc' : 'asc';
    // Date d'ajout (2026-12-06) : l'id départage les fiches créées à la même seconde.
    const orderBy =
      query.sortBy === 'numeroDossier'
        ? [{ numeroDossier: sortOrder as 'asc' | 'desc' }]
        : query.sortBy === 'createdAt'
          ? [{ createdAt: sortOrder as 'asc' | 'desc' }, { id: sortOrder as 'asc' | 'desc' }]
          : [{ nom: sortOrder as 'asc' | 'desc' }, { prenom: sortOrder as 'asc' | 'desc' }];

    const [items, total] = await Promise.all([
      this.prisma.patient.findMany({
        where,
        skip,
        take: limit,
        orderBy,
      }),
      this.prisma.patient.count({ where }),
    ]);

    return {
      items,
      total,
      page,
      pageCount: Math.ceil(total / limit),
    };
  }

  async findOne(cabinetId: number, id: number) {
    const patient = await this.prisma.patient.findUnique({
      where: { id },
      include: {
        toothStates: true,
        appointments: {
          orderBy: { dateDebut: 'desc' },
          take: 10,
        },
        treatments: {
          orderBy: { dateSoin: 'desc' },
          include: { acts: true },
        },
      },
    });

    if (!patient) {
      throw new NotFoundException('Patient introuvable');
    }
    if (patient.cabinetId !== cabinetId) {
      throw new ForbiddenException("Ce patient n'appartient pas à votre cabinet");
    }

    // STEP 4 — compteur no-show calculé à la volée plutôt que dupliqué sur
    // le modèle Patient : le volume par patient reste faible (dizaines de
    // RDV, pas des milliers), un COUNT sur l'index existant
    // Appointment.@@index([patientId]) suffit largement, et évite tout
    // risque de compteur qui dérive de la réalité des RDV.
    const noShowCount = await this.prisma.appointment.count({
      where: { patientId: id, statut: 'no_show' },
    });

    return { ...patient, noShowCount };
  }

  /**
   * STEP 4 — historique complet des no-shows d'un patient (pas seulement
   * les 10 derniers RDV renvoyés par findOne). Dérivé entièrement de
   * `Appointment`/`NoShowRecovery` existants, aucune nouvelle table.
   */
  async getNoShowHistory(cabinetId: number, id: number) {
    const patient = await this.prisma.patient.findUnique({ where: { id } });
    if (!patient || patient.cabinetId !== cabinetId) {
      throw new NotFoundException('Patient introuvable');
    }

    const noShows = await this.prisma.appointment.findMany({
      where: { patientId: id, statut: 'no_show' },
      orderBy: { dateDebut: 'desc' },
      include: {
        type: true,
        medecin: { select: { id: true, nom: true, prenom: true } },
        noShowRecoveries: true,
      },
    });

    return {
      total: noShows.length,
      derniereDateAt: noShows[0]?.dateDebut ?? null,
      rendezVous: noShows,
    };
  }

  async update(cabinetId: number, id: number, dto: UpdatePatientDto, actor?: ActorContext) {
    await this.findOne(cabinetId, id); // vérifier l'accès

    try {
      const updated = await this.prisma.patient.update({
        where: { id },
        data: {
          ...dto,
          dateNaissance: dto.dateNaissance ? new Date(dto.dateNaissance) : undefined,
          // Toute modification manuelle de la fiche confirme que ce n'est plus
          // un simple prospect créé à la volée depuis l'Agenda.
          estProspect: false,
        },
      });

      await this.auditLog.log({
        userId: actor?.userId,
        cabinetId,
        action: 'patient.update',
        entityType: 'Patient',
        entityId: id,
        // On journalise uniquement la liste des champs modifiés, jamais leur
        // contenu (données médicales/personnelles) — voir audit du
        // 2026-09-05, section 8 ("ne pas journaliser d'information médicale
        // inutilement").
        details: { fieldsChanged: Object.keys(dto) },
        ipAddress: actor?.ipAddress,
      });

      return updated;
    } catch (e: any) {
      if (e.code === 'P2002') {
        throw new ConflictException(this.messageConflitUnicite(e));
      }
      throw e;
    }
  }

  /**
   * Volet G — édition rapide de l'étiquette libre depuis la liste
   * Patients, sans passer par update() (qui remet toujours estProspect à
   * false, un effet de bord indésirable pour ce simple champ d'affichage).
   * Chaîne vide normalisée en `null` pour retirer proprement l'étiquette.
   */
  async updateEtiquette(cabinetId: number, id: number, etiquette?: string) {
    const patient = await this.prisma.patient.findUnique({ where: { id } });
    if (!patient) {
      throw new NotFoundException('Patient introuvable');
    }
    if (patient.cabinetId !== cabinetId) {
      throw new ForbiddenException("Ce patient n'appartient pas à votre cabinet");
    }

    return this.prisma.patient.update({
      where: { id },
      data: { etiquette: etiquette?.trim() || null },
    });
  }

  /**
   * Rappels WhatsApp (2026-10-23) : langue des messages modifiée depuis la
   * page Rappels. Comme updateEtiquette, ne touche pas au statut prospect.
   */
  async updateLangueMessages(cabinetId: number, id: number, langueMessages: string) {
    const patient = await this.prisma.patient.findUnique({ where: { id } });
    if (!patient) {
      throw new NotFoundException('Patient introuvable');
    }
    if (patient.cabinetId !== cabinetId) {
      throw new ForbiddenException("Ce patient n'appartient pas à votre cabinet");
    }

    return this.prisma.patient.update({
      where: { id },
      data: { langueMessages },
      select: { id: true, langueMessages: true },
    });
  }

  async delete(cabinetId: number, id: number, actor?: ActorContext) {
    const patient = await this.findOne(cabinetId, id);
    await this.prisma.patient.delete({ where: { id } });

    await this.auditLog.log({
      userId: actor?.userId,
      cabinetId,
      action: 'patient.delete',
      entityType: 'Patient',
      entityId: id,
      details: { numeroDossier: patient.numeroDossier },
      ipAddress: actor?.ipAddress,
    });

    return { success: true };
  }

  async getStats(cabinetId: number) {
    const [total, ceMois] = await Promise.all([
      this.prisma.patient.count({ where: { cabinetId, ...PATIENT_VISIBLE } }),
      this.prisma.patient.count({
        where: {
          cabinetId,
          ...PATIENT_VISIBLE,
          createdAt: {
            gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
          },
        },
      }),
    ]);

    return { total, ceMois };
  }

  /**
   * Liste des patients "à relancer" : leur dernier soin remonte à plus de
   * `months` mois et ils n'ont aucun rendez-vous à venir programmé.
   * Sert de base au module Rappels (recall) du cabinet.
   */
  async getRecalls(cabinetId: number, months = 6) {
    const monthsNum = Number(months) > 0 ? Number(months) : 6;
    const threshold = new Date();
    threshold.setMonth(threshold.getMonth() - monthsNum);

    const patients = await this.prisma.patient.findMany({
      where: { cabinetId },
      select: {
        id: true,
        nom: true,
        prenom: true,
        gsm: true,
        telephoneFixe: true,
        treatments: {
          orderBy: { dateSoin: 'desc' },
          take: 1,
          select: { dateSoin: true },
        },
        appointments: {
          where: {
            dateDebut: { gte: new Date() },
            statut: { not: 'annule' },
          },
          take: 1,
          select: { id: true },
        },
      },
    });

    return patients
      .filter((p) => {
        if (p.appointments.length > 0) return false; // déjà un RDV à venir
        const derniere = p.treatments[0]?.dateSoin;
        if (!derniere) return false; // aucun historique de soin
        return derniere <= threshold;
      })
      .map((p) => {
        const derniereVisite = p.treatments[0].dateSoin;
        const moisEcoules = Math.floor(
          (Date.now() - new Date(derniereVisite).getTime()) / (1000 * 60 * 60 * 24 * 30),
        );
        return {
          id: p.id,
          nom: p.nom,
          prenom: p.prenom,
          gsm: p.gsm,
          telephoneFixe: p.telephoneFixe,
          derniereVisite,
          moisEcoules,
        };
      })
      .sort(
        (a, b) => new Date(a.derniereVisite).getTime() - new Date(b.derniereVisite).getTime(),
      );
  }

  // Bloque la création d'un nouveau patient si le cabinet a déjà atteint
  // la limite de son plan d'abonnement (voir src/billing/plan-limits.ts).
  private async assertSousLaLimite(cabinetId: number) {
    const cabinet = await this.prisma.cabinet.findUnique({
      where: { id: cabinetId },
    });
    if (!cabinet) return;

    const planKey = isValidPlan(cabinet.plan) ? cabinet.plan : 'starter';
    const maxPatients = PLAN_LIMITS[planKey].maxPatients;
    if (maxPatients === null) return; // illimité

    const total = await this.prisma.patient.count({ where: { cabinetId, ...PATIENT_VISIBLE } });
    if (total >= maxPatients) {
      throw new ForbiddenException(
        `Limite de ${maxPatients} patients atteinte pour le plan ${PLAN_LIMITS[planKey].label}. Passez à un plan supérieur pour continuer.`,
      );
    }
  }
}
