import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';

export class CreatePatientDto {
  @ApiProperty({ example: 'Zouabia' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  nom: string;

  @ApiProperty({ example: 'Raouda' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  prenom: string;

  @ApiPropertyOptional({
    example: '00007',
    description:
      'Numéro de dossier personnalisé. Laissé vide, il est généré automatiquement (incrémental par cabinet).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  numeroDossier?: string;

  @ApiPropertyOptional({ example: 'https://instagram.com/mon_compte' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reseauSocial?: string;

  @ApiPropertyOptional({ example: '1986-03-30' })
  @IsOptional()
  @IsDateString()
  dateNaissance?: string;

  @ApiPropertyOptional({ enum: ['M', 'F'] })
  @IsOptional()
  @IsIn(['M', 'F'])
  sexe?: string;

  @ApiPropertyOptional({ example: '22000800' })
  @IsOptional()
  @IsString()
  gsm?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adresse?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ville?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  profession?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  assurance?: string;

  @ApiPropertyOptional({ example: 'Allergie pénicilline. Grossesse en cours.' })
  @IsOptional()
  @IsString()
  antecedents?: string;

  @ApiPropertyOptional({
    description:
      "Marque la fiche comme un simple prospect (créée à la volée lors d'un RDV, pas encore un vrai patient). Se remet automatiquement à false dès que la fiche est modifiée ou que le patient honore un rendez-vous.",
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  estProspect?: boolean;

  @ApiPropertyOptional({
    example: 'VIP',
    description:
      "Étiquette libre affichée dans la liste des patients (parité visuelle Dentalis). Modifiable aussi via PATCH /patients/:id/etiquette sans affecter le statut prospect.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  etiquette?: string;

  @ApiPropertyOptional({
    enum: ['fr', 'ar'],
    description: 'Langue des rappels WhatsApp envoyés au patient (français par défaut).',
  })
  @IsOptional()
  @IsIn(['fr', 'ar'])
  langueMessages?: string;
}

export class UpdatePatientDto extends PartialType(CreatePatientDto) {}

// Rappels WhatsApp (2026-10-23) : changement rapide de langue depuis la page
// Rappels, sans passer par le PATCH générique (qui retire le statut prospect).
export class UpdateLangueMessagesDto {
  @ApiProperty({ enum: ['fr', 'ar'] })
  @IsIn(['fr', 'ar'])
  langueMessages: string;
}

export class UpdateEtiquetteDto {
  @ApiPropertyOptional({
    example: 'VIP',
    description: "Nouvelle étiquette du patient. Chaîne vide ou omise pour la retirer.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  etiquette?: string;
}

export class ListPatientsQueryDto {
  @ApiPropertyOptional({ description: 'Recherche par nom, prénom, GSM' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional({
    description: "Si 'true', ne retourne que les patients ayant un reste à payer strictement positif.",
  })
  @IsOptional()
  @IsString()
  impayesOnly?: string;

  @ApiPropertyOptional({
    description: "Si 'true'/'false', filtre sur le statut prospect. Omis : tous les patients.",
  })
  @IsOptional()
  @IsString()
  estProspect?: string;

  // Tri de la liste (2026-10-02) : par défaut nom/prénom alphabétique,
  // mais on permet aussi de trier par numéro de dossier (demande "trie
  // par nombre de fiche" — la numérotation étant globalement
  // chronologique, trier par N° de dossier revient à trier par ordre de
  // création de la fiche).
  @ApiPropertyOptional({
    enum: ['nom', 'numeroDossier', 'createdAt'],
    default: 'nom',
    description: 'Champ de tri : "nom" (alphabétique), "numeroDossier" ou "createdAt" (date d\'ajout).',
  })
  @IsOptional()
  @IsIn(['nom', 'numeroDossier', 'createdAt'])
  sortBy?: 'nom' | 'numeroDossier' | 'createdAt';

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'asc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';
}
