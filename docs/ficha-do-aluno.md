# Ficha do Aluno — mapeamento

Levantamento feito em 20/12/2026, com uma única conta e o módulo já encerrado.
Contém só estrutura: nomes de campos, tipos, enums e regras institucionais.
Nenhum valor pessoal foi registrado.

Legenda: **[observado]** visto nos dados; **[hipótese]** inferência a confirmar.

## 1. Existem duas fichas

| | Ficha do Aluno | Ficha do estudante |
| --- | --- | --- |
| Onde | Web app em Google Apps Script | Adalove, rota `/student-record` |
| Atualização | Uma vez por dia, de manhã | Na hora |
| Conteúdo | Nota por componente, projeções, comparação com a turma, participação | CRA, carga horária, nota e faltas por módulo |
| A Adata alcança? | Não (ver abaixo) | Sim, via apiv2 |

A Ficha do Aluno roda em um iframe de outra origem
(`n-{hash}.googleusercontent.com/userCodeAppPanel`) dentro de
`script.google.com`. Nenhuma chamada à apiv2 apareceu na aba; a inspeção de
rede não enxergou o tráfego interno do iframe, então a fonte dos dados dela
não foi identificada.

**Decisão sugerida:** usar a ficha como referência de produto e recalcular os
números a partir da apiv2. Ler a ficha exigiria permissão para domínios do
Google (alerta maior na instalação) e dependeria de um HTML sem contrato.

## 2. Seções da Ficha do Aluno

Cabeçalho: módulo, turma, grupo, período, data dos dados e seletor de trimestre
(a troca de trimestre não foi testada).

| Seção | O que mostra | Dá para refazer com a apiv2? |
| --- | --- | --- |
| Onde você está agora | Percentil e quartil na turma | Não: exige notas dos colegas |
| Presença no módulo | Presença, faltas, limite de 20% | Sim |
| Nota no módulo | Nota atual, mínimo e máximo | Sim |
| Tarefas vencidas | Obrigatórias sem nota: a fazer, fazendo, feito | Sim, exceto a média da turma |
| Sprint corrente | Estado da sprint (módulo encerrado na visita) | Parcial |
| Trajetória | Projeção pessimista por semana, com média e top quartil | Só a curva do aluno |
| Foco da próxima sprint | Distância até o top quartil | Não |
| Trajetória entre módulos | Trimestre, módulo, nota, presença, situação, CRA | Sim (`/student-record`) |
| Componentes › Geral | Projeções e fórmula da nota | Sim |
| Componentes › Autoestudo | Média por eixo, comparada à turma | Sim, exceto a turma |
| Componentes › Projeto | Por sprint e artefato: nota do grupo × fator = nota final | Só a nota final |
| Componentes › Prova | Nota e contribuição | Sim |
| Componentes › Participação | Faixa A–E estimada, distribuição da turma e cotas | Não: faixa sem campo no `userdata` |

### Regras de cálculo exibidas

- `nota final = (prova×0,20 + projeto×0,45 + autoestudos×0,35) × fator de participação`.
  Pesos do módulo observado; não tratar como constantes.
- Projeção pessimista: zero em tudo que falta avaliar.
- Projeção otimista: dez em tudo que falta avaliar.
- Participação: cotas A 15%, B 50%, C 20%, D 10%, E 5%. A coordenação pode
  ajustar a faixa, e o multiplicador só entra no fechamento.

## 3. Endpoints da apiv2

Os identificadores vêm como 32 dígitos hexadecimais, sem hífens.
"string(num)" é número serializado como texto.

### GET /student-curriculums/student-record

```
programs[]
  name, programAcronym, curriculumUuid: string
  ch: number                      cra: string(num)
  dateIn: datetime                dateOut, curriculumEventOutName: null
  modules[]
    caption, code, metaprojectName, projectName: string
    courseDescriptionUuid: string
    studentCourseDescriptionUuid: string | null
    startDate: datetime           sequence, equivalencyDate: string(vazia)
    status: "APROVADO" | null     ch: number
    institution, reason: null
    regularInfo
      grade: string(num)          absence: number   (ver armadilhas)
      section, group, advisor, sectionUuid: string
      sectionStatus: "open" | "closed"
      status: "APROVADO" | null   date: datetime
      hoursTheory, hoursPractice: number
      instructors[]: { name: string }
      notes, details: null
    recoveryInfo, optionalInfo    (mesmos campos; vazios nesta conta)
    finalInfo
      grade: string(num)          absence: number
```

### GET /student-curriculums/curriculum/{id}/student-record

```
modules[]
  caption, code, courseDescriptionUuid: string
  programName, programUuid, programAcronym: string
  hoursTheory, hoursPractice: number
  teachingPlan, studentCourseDescriptionUuid: string | null
  sectionUuid, sectionCaption: string | null
  sectionStatus: "closed" | null  is_recovery: 0 | null
  date: datetime | null
  equivalencyDate, institution, reason: null
```

### GET /sections

```
[]
  uuid, caption, projectCaption, orientation: string
  display_caption: string(vazia)  date: date
  status: "open" | "closed"       profile: "student"
```

### GET /sections/{uuid}/userdata

```
section
  sectionUuid, sectionCaption, sectionRepository: string
  sectionDisplayCaption: string(vazia)
  sectionStatus: "open"           sectionType: "Graduação"
  sectionDate: date               sectionAcademicYear: string(num)
  sectionLastUpdate, sectionLastSync: datetime
  sectionHoursOne/Two/Three, sectionToleranceOne/Two/Three: number
  sectionAttendanceTimeOne/Two/Three, sectionAttendanceType: string
  sectionActive, sectionIsRecovery, sectionIsModule12, sectionIsOptional,
  sectionHideAttendance, sectionHideGrades, sectionAttendanceForAll,
  sectionKanbanEnabled, sectionAllowCardMovement, checkRestrictions,
  sectionAttendanceUpdateDeadline, sectionTurnstileCheckin: number
  sectionHasOpenRanking, sectionHasRanking: boolean
  sectionOnboardingMaterialLink, sectionCalendarLink, sectionClassLink: null
  advisorUuid, advisorName, assistantAdvisorUuid, assistantAdvisorName: string
  projectUuid, projectCaption, projectDescription: string
  projectActive: number           projectLastUpdate: datetime
  partnership: object             mbaName: null
roles
  student, instructor, assistantInstructor, advisor, assistantAdvisor,
  observer, observerFull, editor: string(num)
students[]                        (dados de colegas: NÃO persistir)
  uuid, name, groupUuid, groupCaption, avatar_filename: string
  groupImage: string | null       active: number
studentsHaveSameGroups: boolean
activities[]
  studentActivityUuid, activityUuid, sectionUuid, studentUuid: string
  studentActivityId, sort: number
  caption, description, basicActivityURL: string
  folder, folderCaption: string   ("Semana NN")
  type: 1 | 2 | 11 | 21           study_type: "class" | "weekly" | null
  required: 0 | 1                 exam: 0 | 1
  makeup_exam, blocked, favorite: number (0 no observado)
  status: number                  (coluna do kanban)
  evaluated: 0 | 1                (1 quando há nota)
  date: datetime | null           (null em todo type 11 e 21)
  gradeWeight, checkWeight, conceptWeight: number
  gradeResult: string(num)        ("-1" = não lançada)
  isMakeupExamGrade: string(num)  checkResult, conceptResult: number (-1)
  attendance1..3: 10 | 0 | -1
  axisCaption: "COM" | "MTF" | "NEG" | "UEX" | "LID" | null
  axisUuid, professorName: string | null
  assistantProfessorName, assistantProfessorUuid: string | null
  activityFeedback, activityFeedbackGroup: string
  studyQuestion, studyAnswer, activityNotes, activityTags: string
  activityPositivePoints, activityNegativePoints: string(vazia)
  activityRating: number          in_class_activity: null
  absencePeriod: number | null
  absenceAllowanceType, absenceAllowanceTypeName, absenceAllowanceReason,
  absenceAllowanceUuid, ticketNumber: string | null     (sensível)
  allowancePeriod1..3, allowancePeriodnull: object      (sensível)
    absencePeriod, absenceAllowanceType, absenceAllowanceTypeName,
    absenceAllowanceReason, ticketNumber, absenceAllowanceUuid
  exSectionActivityExamUuid, examStatus, releaseAnswerKey, exStudentExamUuid,
  exStudentExamStatus, exStudentExamFinalizationType: null
folders[]
  id, caption, object: string     ("folder" | "activity")
  folder: string | null           notes: string | null
  batch, gradeWeight: string(num) | number
  type: string(vazia) | number    sort: number
group
  groupUuid, groupCaption: string groupImage: null
studentStatus
  absencesCount: number           absencesPercentage: string(num)
  evaluationResult, doneEvaluationResult: string(num)
  doneEvaluateResultFactor, studentStatus, active, details,
  nameGroup, scdUuid, statusComments: null   (módulo ainda "open")
```

### GET /posts?limit

Feed de notícias, sem uso para a Adata.

```
items[]
  uuid, title, slug, content, banner: string
  start_date: datetime            highlighted_post: number
  user: { uuid, name, avatar_filename }
  categories[]: { uuid, caption }
meta: { totalItems, itemCount, itemsPerPage, totalPages, currentPage }: number
```

## 4. Perguntas do levantamento

### (a) Há campo de removido ou arquivado nas activities?

**Não. [observado]** Os candidatos são outra coisa: `status` é a coluna do
kanban, e `blocked` foi 0 em todos os cards. Logo, remoção só aparece como
ausência no payload, e comparar snapshots (`src/captura.js`) é o caminho certo.

Em `status`, só o valor 3 apareceu (feito). 1 = a fazer e 2 = fazendo são
**[hipótese]**.

### (b) Aula futura vem com attendance 0 ou -1?

**Provavelmente -1.** Neste levantamento não havia encontro futuro para
observar. Mas os comentários da versão 4.2.0, conferidos com um módulo em
andamento, registram `-1` como "aula ainda não ocorrida".

`calcularFrequencia()` não depende dessa resposta: encontro com `date` futura
entra no total do módulo e nunca conta como falta, venha `0` ou `-1`.

## 5. Armadilhas do contrato

1. **`absencesPercentage` é fração**, não porcentagem: `"0.02"` significa 2%.
   Multiplicar por 100 antes de exibir.
2. **`absencesCount` não é o número de faltas.** Valia o dobro do total de
   check-ins do módulo. Não usar.
3. **`absence` em `/student-record` guarda a presença em %.** A tela da Adalove
   mostra 100 menos esse valor.
4. **`gradeWeight` já está em pontos percentuais.** Os pesos somaram 35
   (type 11), 45 (type 21) e 20 (`exam: 1`), iguais à fórmula da ficha.
5. **A prova é type 1 com `exam: 1`.** `categoriaDe()` trata todo
   encontro com peso como prova.
6. **`studentStatus` não traz `sectionCaption`** neste payload. O nome
   da turma vem de `/sections` ou de `section.sectionCaption`.
7. **Autoestudo e artefato não têm data.** Só a semana (`folderCaption`).
8. **Falta abonada vem como `attendance: 10`**, com os detalhes em
   `allowancePeriodN`. A ficha exibiu mais faltas que a Adalove; a diferença
   bate com ela contar abonos como falta **[hipótese, um caso]**.
9. **A ficha pode estar atrasada.** A prova já tinha nota na Adalove e seguia
   pendente na ficha.

## 6. Privacidade

A Adata guarda cada activity inteira. Isso inclui motivo e protocolo de abono
(podem revelar dado de saúde), feedbacks e respostas do aluno, que a
`PRIVACY.md` não lista. Recomendação: descartar `absenceAllowance*`,
`allowancePeriod*` e `ticketNumber` antes de gravar. `students[]` hoje não é
persistido e deve continuar assim.
